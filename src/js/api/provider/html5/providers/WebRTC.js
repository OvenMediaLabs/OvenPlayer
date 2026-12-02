/**
 * Created by hoho on 2018. 6. 11..
 */
import Provider from "api/provider/html5/Provider";
import WebRTCLoader from "api/provider/html5/providers/WebRTCLoader";
import WHEPLoader from "api/provider/html5/providers/WHEPLoader";
import { isWebRTC, isWHEP } from "utils/validator";
import { errorTrigger } from "api/provider/utils";
import { PROVIDER_WEBRTC, ERROR, PLAYER_STATE, STATE_IDLE, CONTENT_META_DATA, CONTENT_META_DATA_TYPE_SEI } from "api/constants";
import { ERRORS, PLAYER_WEBRTC_TIMEOUT } from "../../../constants";
import workerScript from '!!raw-loader!../../../worker/RTCTransform.worker.js';

/**
 * @brief   webrtc provider extended core.
 * @param   container player element.
 * @param   playerConfig    config.
 * */

const WebRTC = function (element, playerConfig, adTagUrl) {
    let that = {};
    let webrtcLoader = null;
    let superDestroy_func = null;
    let superPlay_func = null;
    let superStop_func = null;

    let sourceFile = null;

    let audioCtx = null;

    let spec = {
        name: PROVIDER_WEBRTC,
        element: element,
        mse: null,
        listener: null,
        isLoaded: false,
        canSeek: false,
        isLive: false,
        seeking: false,
        state: STATE_IDLE,
        buffer: 0,
        framerate: 0,
        currentQuality: -1,
        currentSource: -1,
        qualityLevels: [],
        sources: [],
        adTagUrl: adTagUrl
    };

    let connectionTimeout = 10000;
    let timeoutMaxRetry = 0;
    let connectionCheckTimer = null;
    let connected = false;
    let connectionStartTime = null;
    let connectedTime = null;

    // SEI parser workers of the current loader, terminated when the loader goes away.
    // A worker does not end by itself when its peer connection closes.
    let streamParserWorkers = [];

    // Blob URL of the SEI parser worker script, created once per provider.
    let streamParserUrl = null;

    const device = () => {
        return {
            isMobile: /Android|webOS|iPhone|iPad|iPod|BlackBerry/i.test(navigator.userAgent),
            iOS: /iPhone|iPad|iPod/i.test(navigator.userAgent)
        }
    };

    const unlockAudio = (audioCtx) => {
        let currentDevice = device();
        let called = false;
        if (currentDevice.isMobile && audioCtx.state === 'suspended') {

            document.addEventListener('touchend', () => {
                if (!called && audioCtx.state !== 'running') {
                    audioCtx.resume();
                    called = true
                }
            })
        }
    };

    function terminateStreamParsers() {

        for (let i = 0; i < streamParserWorkers.length; i++) {
            streamParserWorkers[i].terminate();
        }

        streamParserWorkers = [];
    }

    function loadWebRTCLoader() {

        if (isWebRTC(sourceFile.file, sourceFile.type)) {

            clearTimeout(connectionCheckTimer);

            OvenPlayerConsole.log("WEBRTC : onBeforeLoad : ", sourceFile);

            if (webrtcLoader) {
                webrtcLoader.destroy();
                webrtcLoader = null;
            }

            terminateStreamParsers();

            // Receivers that already have the SEI parser, so it is attached only once.
            const parsedReceivers = [];

            // Parses SEI from the encoded video frames of the receiver (parseStream option).
            // The transform only sees frames when it is attached before the remote description
            // that completes the negotiation is applied. WebRTCLoader applies the server's offer
            // first, so ontrack (loadCallback) is early enough. WHEPLoader applies the server's
            // answer, so it calls this before that, right after creating the receiver.
            // Returns a function that removes the parser again, or nothing if none was attached.
            const attachStreamParser = function (receiver) {

                if (!playerConfig.getConfig().parseStream.enabled || parsedReceivers.indexOf(receiver) >= 0) {
                    return null;
                }

                parsedReceivers.push(receiver);

                if (!streamParserUrl) {
                    streamParserUrl = URL.createObjectURL(new Blob([workerScript], { type: 'application/javascript' }));
                }

                const worker = new Worker(streamParserUrl);

                streamParserWorkers.push(worker);

                if ('RTCRtpScriptTransform' in window) {

                    receiver.transform = new RTCRtpScriptTransform(worker);

                } else {

                    const { readable, writable } = receiver.createEncodedStreams();

                    worker.postMessage({
                        action: 'rtctransform',
                        readable,
                        writable
                    }, [readable, writable]);
                }

                worker.addEventListener('message', (event) => {

                    if (event.data.action === 'sei') {
                        that.trigger(CONTENT_META_DATA, {
                            ...event.data.data,
                            type: CONTENT_META_DATA_TYPE_SEI,
                        });
                    }
                });

                return function () {

                    worker.terminate();
                    streamParserWorkers.splice(streamParserWorkers.indexOf(worker), 1);
                    parsedReceivers.splice(parsedReceivers.indexOf(receiver), 1);
                };
            };

            const loadCallback = function (e) {

                if (element.srcObject) {
                    element.srcObject = null;
                }

                if (audioCtx) {
                    audioCtx.close();
                    audioCtx = null;
                }

                const stream = e.streams[0];

                element.srcObject = stream;

                if (stream.getAudioTracks().length > 0) {

                    // Add some weird code to avoid the audio delay bug in Safari.
                    // We don't even know why this code solves the audio delay.
                    const AudioContext = window.AudioContext || window.webkitAudioContext;

                    // This code resolves audio delay in MacOS not IOS.
                    audioCtx = new AudioContext();
                    unlockAudio(audioCtx);


                    // This code resolves audio delay in IOS.
                    audioCtx.createMediaStreamSource(stream);
                }

                if (e.receiver.track.kind === 'video') {
                    attachStreamParser(e.receiver);
                }
            };

            let internalErrorCallback = null;
            let connectedCallback = null;

            // add callback to check time out
            if (timeoutMaxRetry > 0) {

                internalErrorCallback = function () {

                    clearTimeout(connectionCheckTimer);
                };

                connectedCallback = function () {

                    clearTimeout(connectionCheckTimer);
                    connectedTime = performance.now();
                    connected = true;
                };
            }

            // Both loaders have the same interface. Only the signaling differs:
            // OvenMediaEngine WebSocket signaling, or WHEP over HTTP.
            const Loader = isWHEP(sourceFile.file, sourceFile.type) ? WHEPLoader : WebRTCLoader;

            webrtcLoader = Loader(
                that,
                sourceFile.file,
                loadCallback,
                connectedCallback,
                internalErrorCallback,
                errorTrigger,
                playerConfig,
                spec,
                // Used by WHEPLoader only. WebRTCLoader ignores it.
                attachStreamParser
            );

            connectionStartTime = performance.now();
            webrtcLoader.connect();

            // add connection time out checker
            if (timeoutMaxRetry > 0) {

                that.once(PLAYER_STATE, function (e) {

                    if (!connected) {
                        if (e.newstate === STATE_IDLE) {

                            clearTimeout(connectionCheckTimer);
                            destroyWebRtcLoader();
                        }
                    }
                });

                that.once(ERROR, function () {

                    connected = false;
                    destroyWebRtcLoader();
                });

                connectionCheckTimer = setTimeout(function () {

                    if (timeoutMaxRetry > 0) {
                        if (!connected) {

                            destroyWebRtcLoader();
                            loadWebRTCLoader();
                        }
                    } else {
                        destroyWebRtcLoader();
                        let error = ERRORS.codes[PLAYER_WEBRTC_TIMEOUT];
                        errorTrigger(error, that);
                    }

                    timeoutMaxRetry--;

                }, connectionTimeout);
            }
        }
    }

    function destroyWebRtcLoader() {

        if (webrtcLoader) {
            webrtcLoader.destroy();
            webrtcLoader = null;
            element.srcObject = null;
        }

        terminateStreamParsers();
    }

    that = Provider(spec, playerConfig, function (source) {

        const config = playerConfig.getConfig();

        if (config.webrtcConfig) {

            if (typeof config.webrtcConfig.connectionTimeout === 'number'
                && config.webrtcConfig.connectionTimeout > 0) {

                connectionTimeout = config.webrtcConfig.connectionTimeout;
            }

            if (typeof config.webrtcConfig.timeoutMaxRetry === 'number'
                && config.webrtcConfig.timeoutMaxRetry > 0) {

                timeoutMaxRetry = config.webrtcConfig.timeoutMaxRetry;
            }
        }

        sourceFile = source;
        loadWebRTCLoader();
    });

    superDestroy_func = that.super('destroy');
    superPlay_func = that.super('play');
    superStop_func = that.super('stop');

    OvenPlayerConsole.log("WEBRTC PROVIDER LOADED.");

    that.removeStream = () => {
        element.srcObject = null;
    };


    that.destroy = () => {

        clearTimeout(connectionCheckTimer);

        destroyWebRtcLoader();

        if (streamParserUrl) {
            URL.revokeObjectURL(streamParserUrl);
            streamParserUrl = null;
        }

        OvenPlayerConsole.log("WEBRTC :  PROVIDER DESTROYED.");

        superDestroy_func();

    };

    that.play = () => {

        if (!webrtcLoader) {
            loadWebRTCLoader();
        }

        superPlay_func();
    };

    that.stop = () => {
        clearTimeout(connectionCheckTimer);
        destroyWebRtcLoader();
        superStop_func();
    };

    return that;
};


export default WebRTC;
