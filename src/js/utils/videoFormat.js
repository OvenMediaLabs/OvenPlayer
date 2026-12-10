/**
 * webrtcConfig.preferredVideoFormat: moves the video codec with this name (e.g. "H264", "VP8")
 * to the front of the codecs the transceiver may receive, with setCodecPreferences().
 *
 * The order shows in the next offer or answer the browser creates:
 *   - WHEP, our offer: the server picks the codec, usually the first one it has.
 *   - OvenMediaEngine WebSocket signaling and WHEP counter-offer, our answer: OvenMediaEngine
 *     sends the first codec of the answer.
 *
 * Every payload type of the codec is moved, not only the first one, so the server can still
 * choose among them (e.g. the H.264 profile of the stream). A codec the browser cannot receive,
 * or a browser without setCodecPreferences(), keeps the browser's order.
 *
 * Returns true if the order was changed.
 */
export const preferVideoFormat = function (transceiver, format) {

    if (!format || typeof format !== 'string' || !transceiver ||
        typeof transceiver.setCodecPreferences !== 'function' ||
        typeof RTCRtpReceiver === 'undefined' || typeof RTCRtpReceiver.getCapabilities !== 'function') {
        return false;
    }

    const capabilities = RTCRtpReceiver.getCapabilities('video');

    if (!capabilities || !capabilities.codecs) {
        return false;
    }

    const mimeType = 'video/' + format.toLowerCase();
    const preferred = [];
    const others = [];

    capabilities.codecs.forEach(function (codec) {

        if (codec.mimeType.toLowerCase() === mimeType) {
            preferred.push(codec);
        } else {
            others.push(codec);
        }
    });

    if (preferred.length === 0) {
        return false;
    }

    try {
        transceiver.setCodecPreferences(preferred.concat(others));
    } catch (error) {
        return false;
    }

    return true;
};

// The live video transceivers, e.g. the ones a remote offer created.
export const preferVideoFormatOnReceivers = function (peerConnection, format) {

    if (!format) {
        return false;
    }

    let changed = false;

    peerConnection.getTransceivers().forEach(function (transceiver) {

        if (transceiver.direction !== 'stopped' && transceiver.receiver.track.kind === 'video') {
            changed = preferVideoFormat(transceiver, format) || changed;
        }
    });

    return changed;
};
