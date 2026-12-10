import {
    ERRORS,
    PLAYER_WEBRTC_WHEP_ERROR,
    PLAYER_WEBRTC_NO_ICE_CANDIDATE,
    PLAYER_WEBRTC_CREATE_ANSWER_ERROR,
    PLAYER_WEBRTC_SET_LOCAL_DESC_ERROR,
    PLAYER_WEBRTC_SET_REMOTE_DESC_ERROR,
    PLAYER_WEBRTC_INTERNAL_ERROR,
    PLAYER_WEBRTC_NETWORK_SLOW,
    PLAYER_WEBRTC_UNEXPECTED_DISCONNECT,
    PEER_CONNECTION_PREPARED,
    PEER_CONNECTION_DESTROYED
} from "api/constants";
import { preferVideoFormat, preferVideoFormatOnReceivers } from "utils/videoFormat";

/**
 * WHEP (WebRTC-HTTP Egress Protocol) signaling for the WebRTC provider.
 *
 * Implements the player side of draft-ietf-wish-whep-05 (October 2026, not an RFC yet).
 * Section numbers in the comments below refer to that draft.
 *
 * It has the same interface as WebRTCLoader (connect / destroy), so WebRTC.js can use
 * either one. Only the signaling differs:
 *   - WebRTCLoader: OvenMediaEngine WebSocket signaling. The server makes the SDP offer.
 *   - WHEPLoader:   plain HTTP. The player makes the SDP offer (4.3).
 *
 * Session flow:
 *   1. POST the SDP offer (application/sdp) to the WHEP endpoint URL.
 *   2. "201 Created": SDP answer in the body, session URL in Location, entity-tag in ETag,
 *      STUN/TURN servers in Link.
 *      "406 Not Acceptable" with an SDP body: the server sent its own offer instead
 *      (counter-offer, 4.3.2). We answer it with a PATCH to the session URL.
 *   3. PATCH the gathered local ICE candidates to the session URL (trickle ICE, 4.5.2).
 *   4. DELETE the session URL to end the session (4.4).
 *
 * Not implemented (all optional in the draft):
 *   - ICE restart (4.5.3). A dropped connection is reported as an error, as WebRTCLoader does.
 *   - Waiting for Retry-After on 409 / 503 (4.3.9, 4.7). The response is reported as an error
 *     and is not retried. webrtcConfig.timeoutMaxRetry retries only a connection that does not
 *     come up within webrtcConfig.connectionTimeout; an error stops it, as with WebRTCLoader.
 *   - Protocol extensions (4.10). Their Link header fields are ignored.
 */
const WHEPLoader = function (provider,
    endpointUrl,
    loadCallback,
    connectedCallback,
    internalErrorCallback,
    errorTrigger,
    playerConfig,
    spec,
    attachStreamParser) {

    const that = {};

    const webrtcConfig = playerConfig.getConfig().webrtcConfig || {};

    // Packet loss check, the same as WebRTCLoader's (webrtcConfig.recoverPacketLoss, off by default).
    // Every 2 seconds it reads how many video packets were lost since the last reading. When the
    // average of the last 8 readings stays above 40 for 60 readings in a row (about 2 minutes), the
    // connection is closed with PLAYER_WEBRTC_NETWORK_SLOW so that autoFallback can move on to the
    // next source. Like WebRTCLoader, it runs only while autoFallback is on.
    const recoverPacketLoss = webrtcConfig.recoverPacketLoss === true;
    let lossCheckTimer = null;
    let lostPacketsArr = [];
    let prevPacketsLost = 0;
    let avgMoreThanThresholdCount = 0;

    let peerConnection = null;

    // Session URL from the Location header. PATCH and DELETE requests go here.
    let sessionUrl = null;

    // Entity-tag of the session, sent in If-Match with trickle PATCH requests (4.5.1).
    let etag = null;

    // Trickle ICE is used only in the normal flow, where we sent the offer and got "201 Created".
    // In the counter-offer flow the answer goes out without candidates, and the server learns
    // our address from our ICE connectivity checks (peer-reflexive candidates).
    let trickleEnabled = false;

    // Local candidates, buffered so they can be sent in a single PATCH (4.5.2).
    let localCandidates = [];

    // Number of local candidates gathered, counted in every flow (trickle or counter-offer).
    let localCandidateCount = 0;

    // The stream handed to loadCallback, holding every received track (see ontrack).
    let mediaStream = null;

    // Removes the SEI parser from our own video receiver (see acceptCounterOffer).
    let detachStreamParser = null;

    // Set once the session is closed, by the player or by an error. Later callbacks are ignored.
    let closed = false;

    function playerError(code, error) {

        const tempError = ERRORS.codes[code];
        tempError.error = error;
        return tempError;
    }

    function createHeaders(contentType) {

        const headers = {};

        if (contentType) {
            headers['Content-Type'] = contentType;
        }

        // User headers, added last so they can override the ones above (same as OvenLiveKit-Web's
        // connectionConfig.httpHeaders). This is also where the bearer token goes, e.g.
        // { 'Authorization': 'Bearer <token>' }. 4.9.1 asks for the token on every request and for no
        // Authorization header when none is configured; both follow from sending exactly these headers.
        if (webrtcConfig.httpHeaders) {
            Object.assign(headers, webrtcConfig.httpHeaders);
        }

        return headers;
    }

    function isSdpResponse(response) {

        const contentType = response.headers.get('Content-Type') || '';

        // Content-Type may carry parameters, e.g. "application/sdp; valid-until=..." (4.3.2).
        return contentType.toLowerCase().indexOf('application/sdp') === 0;
    }

    // Chrome decodes Opus as mono unless the local description has stereo=1 in the Opus fmtp line.
    // WebRTCLoader munges its answer for the same reason (OvenMediaEngine issue #203).
    // Here we add it to every local description; mono streams are not affected.
    function forceStereoOpus(sdp) {

        const lines = sdp.split('\r\n');
        let opusPayloadType = null;

        for (let i = 0; i < lines.length; i++) {

            // "a=rtpmap:111 opus/48000/2"
            const match = lines[i].match(/^a=rtpmap:(\d+) opus\/48000/i);

            if (match) {
                opusPayloadType = match[1];
                break;
            }
        }

        if (opusPayloadType === null) {
            return sdp;
        }

        for (let i = 0; i < lines.length; i++) {

            // "a=fmtp:111 minptime=10;useinbandfec=1"
            if (lines[i].indexOf('a=fmtp:' + opusPayloadType + ' ') === 0) {

                if (lines[i].indexOf('stereo=1') === -1) {
                    lines[i] = lines[i] + ';stereo=1';
                }
                break;
            }
        }

        return lines.join('\r\n');
    }

    // Parses STUN/TURN servers from the Link header (4.8, format from RFC 9725), e.g.
    //   <stun:stun.example.net>; rel="ice-server"
    //   <turn:turn.example.net?transport=udp>; rel="ice-server"; username="user"; credential="pass"; credential-type="password"
    // fetch() joins multiple Link header fields with ", ".
    // Limitation: a quoted value containing "<" breaks this parser.
    function parseIceServers(linkHeader) {

        const iceServers = [];
        const linkRegEx = /<([^>]+)>([^<]*)/g;
        let link;

        while ((link = linkRegEx.exec(linkHeader)) !== null) {

            const params = {};
            const paramRegEx = /;\s*([^\s=;,]+)\s*=\s*(?:"([^"]*)"|([^\s;,]+))/g;
            let param;

            while ((param = paramRegEx.exec(link[2])) !== null) {
                params[param[1].toLowerCase()] = param[2] !== undefined ? param[2] : param[3];
            }

            // 4.10: other rel values (protocol extensions) are ignored.
            if (!params.rel || params.rel.toLowerCase() !== 'ice-server') {
                continue;
            }

            // RTCPeerConnection only takes password credentials.
            if (params['credential-type'] && params['credential-type'] !== 'password') {
                continue;
            }

            const iceServer = { urls: link[1] };

            if (params.username !== undefined) {
                iceServer.username = params.username;
            }

            if (params.credential !== undefined) {
                iceServer.credential = params.credential;
            }

            iceServers.push(iceServer);
        }

        return iceServers;
    }

    // Uses the ICE servers the server announced in the Link header, unless webrtcConfig.iceServers
    // is set. The player setting wins, the same priority WebRTCLoader uses.
    // This has to run before setLocalDescription() because ICE gathering starts there. That is why
    // the offer is POSTed before it is applied locally.
    function applyIceServers(linkHeader) {

        if (webrtcConfig.iceServers || !linkHeader) {
            return;
        }

        const iceServers = parseIceServers(linkHeader);

        if (iceServers.length === 0) {
            return;
        }

        OvenPlayerConsole.log("WHEPLoader ICE servers from Link header : ", iceServers);

        try {

            const configuration = peerConnection.getConfiguration();
            configuration.iceServers = iceServers;
            peerConnection.setConfiguration(configuration);

        } catch (error) {

            // Not fatal: the connection can still succeed without STUN/TURN.
            OvenPlayerConsole.log("WHEPLoader failed to apply ICE servers : ", error);
        }
    }

    // Builds the trickle ICE fragment (application/trickle-ice-sdpfrag, RFC 8840), e.g.
    //   a=ice-ufrag:EsAw
    //   a=ice-pwd:P2uYro0UCOQ4zxjKXaWCBui1
    //   m=audio 9 UDP/TLS/RTP/SAVPF 111
    //   a=mid:0
    //   a=candidate:...
    //   a=end-of-candidates
    // With max-bundle all media share one transport, so the fragment carries only the first
    // m-section, which is the offerer-tagged m-section of the BUNDLE group (4.5.2).
    function buildTrickleFragment(sdp, candidates) {

        const lines = sdp.split('\r\n');
        let ufrag = null;
        let pwd = null;
        let mLine = null;
        let mid = null;

        for (let i = 0; i < lines.length; i++) {

            const line = lines[i];

            if (line.indexOf('m=') === 0) {

                if (mLine) {
                    break;
                }
                mLine = line;

            } else if (line.indexOf('a=ice-ufrag:') === 0 && ufrag === null) {

                ufrag = line;

            } else if (line.indexOf('a=ice-pwd:') === 0 && pwd === null) {

                pwd = line;

            } else if (line.indexOf('a=mid:') === 0 && mLine && mid === null) {

                mid = line;
            }
        }

        const fragment = [ufrag, pwd, mLine, mid];

        for (let i = 0; i < candidates.length; i++) {
            fragment.push('a=' + candidates[i].candidate);
        }

        // We send only after gathering completes, so the list is final.
        fragment.push('a=end-of-candidates');

        return fragment.join('\r\n') + '\r\n';
    }

    // 4.5.2: send all local candidates in one PATCH once gathering is complete.
    // A failure is not fatal. Servers may not support trickle ICE (they answer "422"), and the
    // server can still learn our address from our ICE connectivity checks.
    function sendLocalCandidates() {

        if (closed || !sessionUrl || localCandidates.length === 0) {
            return;
        }

        const headers = createHeaders('application/trickle-ice-sdpfrag');

        // 4.5.1: trickle requests are conditional on the session's entity-tag.
        if (etag) {
            headers['If-Match'] = etag;
        }

        const body = buildTrickleFragment(peerConnection.localDescription.sdp, localCandidates);

        OvenPlayerConsole.log("WHEPLoader send candidates : ", body);

        fetch(sessionUrl, {
            method: 'PATCH',
            headers: headers,
            body: body
        }).then(function (response) {

            if (!response.ok) {
                OvenPlayerConsole.log("WHEPLoader trickle ICE not accepted : ", response.status);
            }
        }).catch(function (error) {

            OvenPlayerConsole.log("WHEPLoader trickle ICE failed : ", error);
        });
    }

    function checkPacketLoss() {

        clearTimeout(lossCheckTimer);

        lossCheckTimer = setTimeout(function () {

            if (closed || !peerConnection) {
                return;
            }

            peerConnection.getStats().then(function (stats) {

                if (closed || !stats || !playerConfig.getConfig().autoFallback) {
                    return;
                }

                stats.forEach(function (report) {

                    if (report.type !== 'inbound-rtp' || report.kind !== 'video' || report.isRemote) {
                        return;
                    }

                    // packetsLost is a running total. The difference is the loss since the last reading.
                    lostPacketsArr.push(report.packetsLost - prevPacketsLost);

                    if (lostPacketsArr.length > 8) {
                        lostPacketsArr.shift();
                    }

                    if (lostPacketsArr.length === 8) {

                        const avg8Losses = lostPacketsArr.reduce(function (sum, lost) {
                            return sum + lost;
                        }, 0) / 8;

                        OvenPlayerConsole.log("WHEPLoader last 8 lost packets avg : " + avg8Losses, lostPacketsArr);

                        if (avg8Losses > 40) {

                            avgMoreThanThresholdCount++;

                            if (avgMoreThanThresholdCount >= 60) {
                                OvenPlayerConsole.log("WHEPLoader network unstable.");
                                closePeer(playerError(PLAYER_WEBRTC_NETWORK_SLOW));
                            }
                        } else {
                            avgMoreThanThresholdCount = 0;
                        }
                    }

                    prevPacketsLost = report.packetsLost;
                });

                if (!closed) {
                    checkPacketLoss();
                }
            });

        }, 2000);
    }

    function applyPlayoutDelayHint() {

        if (!webrtcConfig.playoutDelayHint || !peerConnection) {
            return;
        }

        const hint = webrtcConfig.playoutDelayHint;
        const receivers = peerConnection.getReceivers();

        for (let i = 0; i < receivers.length; i++) {

            const receiver = receivers[i];

            receiver.playoutDelayHint = hint;

            if (receiver.track.kind === 'audio') {
                receiver.jitterBufferDelayHint = hint;
            }

            OvenPlayerConsole.log("WebRTC playoutDelayHint", receiver, hint);
        }
    }

    function createPeerConnection() {

        const configuration = {
            // 4.6.1: BUNDLE with the max-bundle policy is mandatory.
            bundlePolicy: 'max-bundle'
        };

        if (webrtcConfig.iceServers) {
            configuration.iceServers = webrtcConfig.iceServers;
        }

        // Applies to player-set ICE servers and to the ones from the Link header. Unlike
        // WebRTCLoader, the player never forces "relay" on its own: a WHEP server may announce
        // STUN servers only, and "relay" would then never connect. OvenMediaEngine does not need
        // it either. For ?transport=relay it sends no reachable candidate, so the browser can only
        // connect through TURN.
        if (webrtcConfig.iceTransportPolicy) {
            configuration.iceTransportPolicy = webrtcConfig.iceTransportPolicy;
        }

        OvenPlayerConsole.log("WHEPLoader Peer Connection Config : ", configuration);

        peerConnection = new RTCPeerConnection(configuration);
        provider.trigger(PEER_CONNECTION_PREPARED, peerConnection);

        // 4.3.6: receive-only, one audio and one video m-section. The server rejects (port 0)
        // the kind it does not have, e.g. the video m-section for an audio-only stream (4.3.4).
        peerConnection.addTransceiver('audio', { direction: 'recvonly' });
        const videoTransceiver = peerConnection.addTransceiver('video', { direction: 'recvonly' });

        if (preferVideoFormat(videoTransceiver, webrtcConfig.preferredVideoFormat)) {
            OvenPlayerConsole.log("WHEPLoader preferred video format : ", webrtcConfig.preferredVideoFormat);
        }

        // The SEI parser (an encoded-frame transform) must be attached before the answer is
        // applied, or frames bypass it. ontrack fires while the answer is applied, which is
        // too late, and attaching after our offer is applied locally is too late in Chrome as
        // well, so attach it here. loadCallback skips a receiver that already has it.
        if (attachStreamParser) {
            detachStreamParser = attachStreamParser(videoTransceiver.receiver);
        }

        peerConnection.onicecandidate = function (e) {

            if (e.candidate) {

                // Some browsers report end-of-candidates as an empty candidate string.
                if (e.candidate.candidate) {

                    localCandidateCount++;

                    if (trickleEnabled) {
                        localCandidates.push(e.candidate);
                    }
                }
                return;
            }

            // A null candidate means gathering is complete.

            // Without a local candidate no candidate pair can form, so ICE stays "new" and never
            // reaches "failed": the player would wait forever without an error. This happens with
            // iceTransportPolicy "relay" when no TURN server is usable (none given, unreachable,
            // or rejected credentials).
            if (localCandidateCount === 0) {
                closePeer(playerError(PLAYER_WEBRTC_NO_ICE_CANDIDATE, 'ICE gathering completed without a local candidate.'));
                return;
            }

            if (trickleEnabled) {
                sendLocalCandidates();
            }
        };

        peerConnection.onconnectionstatechange = function (e) {

            OvenPlayerConsole.log("[on connection state change]", peerConnection.connectionState, e);

            if (peerConnection.connectionState === 'connected' && connectedCallback) {
                connectedCallback();
            }
        };

        // Firefox has no onconnectionstatechange, so check the ICE state too (same as WebRTCLoader).
        peerConnection.oniceconnectionstatechange = function (e) {

            const state = peerConnection.iceConnectionState;

            OvenPlayerConsole.log("[on ice connection state change]", state, e);

            if (state === 'connected' && connectedCallback) {
                connectedCallback();
            }

            // "disconnected" is treated as the end of the connection, as in WebRTCLoader, because
            // there is no ICE restart. "failed" is handled too: WebRTCLoader notices a dead server
            // when its WebSocket closes, but WHEP has no open channel, so a connection that never
            // gets up would otherwise hang without an error.
            if (state === 'disconnected' || state === 'failed' || state === 'closed') {
                closePeer(playerError(PLAYER_WEBRTC_UNEXPECTED_DISCONNECT));
            }
        };

        peerConnection.ontrack = function (e) {

            OvenPlayerConsole.log("stream received.");

            // Fires once per track. checkPacketLoss() restarts its timer, so only one check runs.
            if (recoverPacketLoss) {
                checkPacketLoss();
            }

            // WHEP carries a single MediaStream (4.6.2), but a server may still give each track its
            // own stream id, or none. loadCallback plays e.streams[0], so with separate streams the
            // second track would replace the first. Collect the tracks into one stream instead.
            if (!mediaStream) {
                mediaStream = new MediaStream();
            }

            if (mediaStream.getTracks().indexOf(e.track) < 0) {
                mediaStream.addTrack(e.track);
            }

            loadCallback({ streams: [mediaStream], receiver: e.receiver, track: e.track });
            applyPlayoutDelayHint();
        };
    }

    // "201 Created": apply our offer and the server's answer.
    function acceptAnswer(offer, answerSdp) {

        const pc = peerConnection;

        pc.setLocalDescription(offer).then(function () {

            if (closed) {
                return;
            }

            return pc.setRemoteDescription({ type: 'answer', sdp: answerSdp }).catch(function (error) {

                closePeer(playerError(PLAYER_WEBRTC_SET_REMOTE_DESC_ERROR, error));
            });

        }, function (error) {

            closePeer(playerError(PLAYER_WEBRTC_SET_LOCAL_DESC_ERROR, error));
        });
    }

    // 4.3.2: the server answered our POST with its own offer. We answer it and PATCH the
    // answer (application/sdp) to the session URL. The server replies "204 No Content".
    // The "valid-until" Content-Type parameter is ignored because we answer right away.
    function acceptCounterOffer(offerSdp) {

        const pc = peerConnection;
        let answer = null;

        // Applying a remote offer reuses only transceivers created by addTrack(), not the recvonly
        // ones we added with addTransceiver() for our own offer, so the server's offer gets new
        // transceivers and ours would stay unused. Stop ours so that only the negotiated ones remain.
        pc.getTransceivers().forEach(function (transceiver) {
            transceiver.stop();
        });

        // The parser on our stopped video receiver would stay idle. loadCallback attaches a new
        // one to the negotiated receiver (ontrack fires while the server's offer is applied).
        if (detachStreamParser) {
            detachStreamParser();
            detachStreamParser = null;
        }

        pc.setRemoteDescription({ type: 'offer', sdp: offerSdp }).then(function () {

            // The server's offer created new transceivers, so the preference set on ours is gone.
            if (preferVideoFormatOnReceivers(pc, webrtcConfig.preferredVideoFormat)) {
                OvenPlayerConsole.log("WHEPLoader preferred video format : ", webrtcConfig.preferredVideoFormat);
            }

            return pc.createAnswer();

        }).then(function (desc) {

            answer = { type: 'answer', sdp: forceStereoOpus(desc.sdp) };
            return pc.setLocalDescription(answer);

        }).then(function () {

            if (closed) {
                return;
            }

            return fetch(sessionUrl, {
                method: 'PATCH',
                headers: createHeaders('application/sdp'),
                body: answer.sdp
            }).then(function (response) {

                if (!response.ok) {
                    closePeer(playerError(PLAYER_WEBRTC_WHEP_ERROR, { status: response.status }));
                }
            });

        }).catch(function (error) {

            closePeer(playerError(PLAYER_WEBRTC_WHEP_ERROR, error));
        });
    }

    function handlePostResponse(offer, response, body) {

        const location = response.headers.get('Location');

        if (location) {
            // Location may be relative. Resolve it against the final URL, after redirects.
            sessionUrl = new URL(location, response.url).toString();
        }

        if (closed) {
            // Closed while the POST was in flight. The server may have created the session
            // anyway, so end it now that its URL is known.
            deleteSession(false);
            return;
        }

        OvenPlayerConsole.log("WHEPLoader POST response : ", response.status, "session URL : ", sessionUrl);

        if (response.status === 201) {

            if (!sessionUrl) {
                // Required by 4.3.1. A common cause is a server that does not expose Location
                // through CORS (Access-Control-Expose-Headers). Playback still works without it,
                // but the session cannot be trickled to or deleted.
                OvenPlayerConsole.log("WHEPLoader no Location header in 201 response.");
            }

            etag = response.headers.get('ETag');
            trickleEnabled = !!sessionUrl;

            applyIceServers(response.headers.get('Link'));
            acceptAnswer(offer, body);
            return;
        }

        // 4.3.3: a 406 is a counter-offer only when it carries an SDP body. Otherwise it is an
        // ordinary error.
        if (response.status === 406 && isSdpResponse(response)) {

            if (!sessionUrl) {
                closePeer(playerError(PLAYER_WEBRTC_WHEP_ERROR, { status: response.status, body: 'No Location header in counter-offer.' }));
                return;
            }

            applyIceServers(response.headers.get('Link'));
            acceptCounterOffer(body);
            return;
        }

        // 4.1: status codes must not be mapped to specific causes. All failures are reported with
        // one error code, together with the status and body (which may be RFC 9457 problem details).
        closePeer(playerError(PLAYER_WEBRTC_WHEP_ERROR, {
            status: response.status,
            statusText: response.statusText,
            body: body
        }));
    }

    function postOffer(offer) {

        // 4.7: fetch follows redirects (the endpoint should use 307) and keeps the method and body.
        // The POST is not aborted when the player closes: the server may already have created
        // the session, and only the response tells its URL (see handlePostResponse).
        fetch(endpointUrl, {
            method: 'POST',
            headers: createHeaders('application/sdp'),
            body: offer.sdp
        }).then(function (response) {

            return response.text().then(function (body) {
                handlePostResponse(offer, response, body);
            });

        }).catch(function (error) {

            // Network failure or a CORS rejection.
            closePeer(playerError(PLAYER_WEBRTC_WHEP_ERROR, error));
        });
    }

    // 4.4: end the session. Servers must not rely on this request (the session also ends when ICE
    // consent expires), so failures are only logged.
    function deleteSession(keepalive) {

        if (!sessionUrl) {
            return;
        }

        const url = sessionUrl;
        sessionUrl = null;

        fetch(url, {
            method: 'DELETE',
            headers: createHeaders(),
            keepalive: keepalive
        }).catch(function (error) {

            OvenPlayerConsole.log("WHEPLoader DELETE failed : ", error);
        });
    }

    // On page unload the provider is not destroyed, so DELETE the session here.
    // keepalive lets the request outlive the page.
    function onPageHide() {

        deleteSession(true);
    }

    function closePeer(error) {

        if (closed) {
            return;
        }

        closed = true;

        OvenPlayerConsole.log('WHEPLoader closePeer()');

        window.removeEventListener('pagehide', onPageHide);

        clearTimeout(lossCheckTimer);

        if (peerConnection) {

            peerConnection.close();
            peerConnection = null;
            provider.trigger(PEER_CONNECTION_DESTROYED);
        }

        deleteSession(false);

        if (error) {

            if (internalErrorCallback) {
                internalErrorCallback(error);
            }

            errorTrigger(error, provider);
        }
    }

    that.connect = () => {

        OvenPlayerConsole.log("WHEPLoader connecting...");
        OvenPlayerConsole.log("WHEPLoader url : " + endpointUrl);

        window.addEventListener('pagehide', onPageHide);

        try {

            createPeerConnection();

        } catch (error) {

            closePeer(playerError(PLAYER_WEBRTC_INTERNAL_ERROR, error));
            return;
        }

        // 4.3: the offer is sent without candidates, which 4.5.2 allows. setLocalDescription() runs
        // only after the POST response arrives (see applyIceServers), so gathering starts then.
        // This also keeps 4.5.2's rule that candidates wait for the "201 Created" response.
        peerConnection.createOffer().then(function (desc) {

            if (closed) {
                return;
            }

            postOffer({ type: 'offer', sdp: forceStereoOpus(desc.sdp) });

        }).catch(function (error) {

            closePeer(playerError(PLAYER_WEBRTC_CREATE_ANSWER_ERROR, error));
        });
    };

    that.destroy = () => {

        closePeer();
    };

    return that;
};

export default WHEPLoader;
