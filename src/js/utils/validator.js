import {extractExtension} from "utils/strings";

export const isRtmp = function (file, type) {
    if (file) {
        return (file.indexOf('rtmp:') == 0 || type == 'rtmp');
    }
};
export const isWebRTC = function (file, type) {
    if (file) {
        return (file.indexOf('ws:') === 0 || file.indexOf('wss:') === 0 || type === 'webrtc' || isWHEP(file, type));
    }
    return false;
};
// WHEP endpoints are plain http(s) URLs, so only an explicit type can identify them.
// isWebRTC() is also true for them: they are played by the WebRTC provider.
export const isWHEP = function (file, type) {
    if (file) {
        return type === 'whep';
    }
    return false;
};
export const isHls = function (file, type) {
    if (file) {
        return (type === 'hls' || type === 'm3u8' || type === 'application/vnd.apple.mpegurl' || extractExtension(file) == 'm3u8');

    }
};
export const isDash = function (file, type) {
    if (file) {
        return (type === 'mpd' || type === 'dash' || type === 'application/dash+xml' || extractExtension(file) == 'mpd');

    }
};

export const checkAndGetContainerElement = function (container) {
    if (!container) {

        return null;
    }

    let containerElement = null;

    if (typeof container === 'string') {

        containerElement = document.getElementById(container);
    } else if (container.nodeType) {

        containerElement = container;
    } else {

        return null;
    }

    return containerElement;
};