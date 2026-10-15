const PORT = parseInt(process.env.TRANSCRIPT_PORT, 10) || 3000;

const BASE_URL = (process.env.PUBLIC_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

function getViewUrl(id) {
    return `${BASE_URL}/t/${id}`;
}

function getDownloadUrl(id) {
    return `${BASE_URL}/t/${id}/download`;
}

function getViewTextUrl(id) {
    return `${BASE_URL}/t/${id}/txt`;
}

function getDownloadTextUrl(id) {
    return `${BASE_URL}/t/${id}/txt/download`;
}

function getAuthCallbackUrl() {
    return `${BASE_URL}/auth/callback`;
}

module.exports = { PORT, BASE_URL, getViewUrl, getDownloadUrl, getViewTextUrl, getDownloadTextUrl, getAuthCallbackUrl };
