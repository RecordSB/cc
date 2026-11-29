// Helper functions for base64 encoding/decoding of stored password
let currentPassword = null;
const WORKER_URL = "https://church-recorder-worker.tarstco.workers.dev"
const LOCK_KEY = 'recordsb_lockout_until';
const PASSWORD_STORAGE_KEY = 'recordsb_password';

function getStoredPassword() {
    const rawSaved = localStorage.getItem(PASSWORD_STORAGE_KEY);
    return rawSaved ? decodePassword(rawSaved) : '';
}

function setStoredPassword(password) {
    if (!password) {
        localStorage.removeItem(PASSWORD_STORAGE_KEY);
        return;
    }
    localStorage.setItem(PASSWORD_STORAGE_KEY, encodePassword(password));
}

function getLockoutUntil() {
    return parseInt(localStorage.getItem(LOCK_KEY) || '0', 10) || 0;
}

function isLockedOut() {
    const until = getLockoutUntil();
    if (!until) return false;
    if (Date.now() >= until) {
        localStorage.removeItem(LOCK_KEY);
        return false;
    }
    return true;
}

function encodePassword(pw) {
    if (!pw) return '';
    try { return btoa(encodeURIComponent(pw)); } catch (e) { return pw; }
}
function decodePassword(encoded) {
    if (!encoded) return '';
    try { return decodeURIComponent(atob(encoded)); } catch (e) { return encoded; }
}

document.addEventListener("DOMContentLoaded", async () => {
    if (isLockedOut()) {
        window.location.replace('/index.html');
        return;
    }

    const existingPassword = getStoredPassword();

    // Ignore URL share passwords when the user is already signed in with a saved local password.
    if (!existingPassword) {
        // Check for ?pw= in search query parameters
        const urlParams = new URLSearchParams(window.location.search);
        const pwParam = urlParams.get('pw');
        if (pwParam) {
            try {
                const decodedParamPw = decodePassword(pwParam);
                if (decodedParamPw) {
                    setStoredPassword(decodedParamPw);
                    // Clean up URL query parameter without reloading page
                    const cleanUrl = window.location.protocol + "//" + window.location.host + window.location.pathname + window.location.hash;
                    window.history.replaceState({}, document.title, cleanUrl);
                }
            } catch (e) {
                console.error("Failed to process pw URL parameter:", e);
            }
        }

        // Also check for ?pw= embedded inside the URL hash (e.g. #filename?pw=...)
        // This is how share links from script.js are structured.
        const hashStr = window.location.hash ? window.location.hash.substring(1) : '';
        if (hashStr.includes('?')) {
            const hashQuery = hashStr.split('?')[1];
            const hashParams = new URLSearchParams(hashQuery);
            const hashPw = hashParams.get('pw');
            if (hashPw) {
                try {
                    const decodedHashPw = decodePassword(hashPw);
                    if (decodedHashPw) {
                        setStoredPassword(decodedHashPw);
                        // Clean up the ?pw= from the hash without reloading
                        const cleanHash = hashStr.split('?')[0];
                        const cleanUrl = window.location.protocol + '//' + window.location.host + window.location.pathname + '#' + cleanHash;
                        window.history.replaceState({}, document.title, cleanUrl);
                    }
                } catch (e) {
                    console.error('Failed to process pw hash parameter:', e);
                }
            }
        }
    }

    const savedPassword = getStoredPassword();
    if (savedPassword) {
        currentPassword = savedPassword;
        document.getElementById('login-screen-clip').classList.add('hidden');
        document.getElementById('clip-app-wrapper').classList.remove('hidden');
        await loadClipByHash();
    } else {
        document.getElementById('clip-app-wrapper').classList.add('hidden');
        document.getElementById('login-screen-clip').classList.remove('hidden');
    }

    const loginForm = document.getElementById("login-form-clip");
    if (loginForm) loginForm.addEventListener("submit", handleLogin);

    window.addEventListener('hashchange', async () => {
        if (currentPassword) {
            await loadClipByHash();
        }
    });
});

async function apiCall(endpoint, method = "GET", body = null) {
    const headers = { "Content-Type": "application/json" };
    if (currentPassword) headers["X-Password"] = currentPassword;

    const options = { method, headers };
    if (body) options.body = JSON.stringify(body);

    const response = await fetch(`${WORKER_URL}${endpoint}`, options);
    return response;
}

async function handleLogin(e) {
    e.preventDefault();
    const pwdInput = document.getElementById("password-clip").value;
    const errorEl = document.getElementById("login-error-clip");
    const submitBtn = document.getElementById("login-submit-clip");

    if (errorEl) errorEl.classList.add("hidden");
    if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = "Logging in...";
    }

    try {
        currentPassword = pwdInput;
        const recRes = await apiCall("/recordings");
        if (recRes.status === 401) {
            currentPassword = null;
            if (errorEl) {
                errorEl.textContent = "Incorrect password. Please try again.";
                errorEl.classList.remove('hidden');
            }
            if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Log In"; }
            return;
        }
        if (!recRes.ok) throw new Error("Failed to authenticate.");

        const encodedPw = encodePassword(pwdInput);
        localStorage.setItem(PASSWORD_STORAGE_KEY, encodedPw);
        document.getElementById('login-screen-clip').classList.add('hidden');
        document.getElementById('clip-app-wrapper').classList.remove('hidden');
        await loadClipByHash();

    } catch (error) {
        currentPassword = null;
        if (errorEl) {
            errorEl.textContent = error.message || String(error);
            errorEl.classList.remove("hidden");
        }
        if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.textContent = "Log In";
        }
    }
}

async function loadClipByHash() {
    let rawHash = window.location.hash ? window.location.hash.substring(1) : '';
    // If ?pw= was part of the hash or attached to it, split on '?'
    if (rawHash.includes('?')) {
        const parts = rawHash.split('?');
        rawHash = parts[0];
    }
    const loadingEl = document.getElementById('clip-loading');
    const errorCard = document.getElementById('clip-error-card');
    const contentEl = document.getElementById('clip-content');
    const errorTitle = document.getElementById('clip-error-title');
    const errorDesc = document.getElementById('clip-error-desc');

    if (loadingEl) loadingEl.classList.remove('hidden');
    if (errorCard) errorCard.classList.add('hidden');
    if (contentEl) contentEl.classList.add('hidden');

    if (!rawHash) {
        if (loadingEl) loadingEl.classList.add('hidden');
        if (errorCard) errorCard.classList.remove('hidden');
        if (errorTitle) errorTitle.textContent = "No Recording Specified";
        if (errorDesc) errorDesc.textContent = "Open a recording's Share link, or choose a recording from the home page.";
        return;
    }

    try {
        const decodedHash = decodeURIComponent(rawHash).trim();
        const byId = decodedHash.startsWith('id:');
        const recordingId = byId ? decodedHash.slice(3) : '';
        const res = await apiCall("/recordings");
        if (res.status === 401) {
            currentPassword = null;
            localStorage.removeItem(PASSWORD_STORAGE_KEY);
            if (loadingEl) loadingEl.classList.add('hidden');
            document.getElementById('clip-app-wrapper').classList.add('hidden');
            document.getElementById('login-screen-clip').classList.remove('hidden');
            return;
        }
        if (!res.ok) throw new Error("Failed to fetch recordings");
        const recordings = await res.json();

        const matches = recordings.filter(r => {
            if (byId) return String(r.id || r.jobId || '') === recordingId;
            const name = (r.recording_name || r.recordingName || '').trim();
            return name.toLowerCase() === decodedHash.toLowerCase();
        });

        if (loadingEl) loadingEl.classList.add('hidden');

        if (!byId && matches.length > 1) {
            if (errorCard) errorCard.classList.remove('hidden');
            if (errorTitle) errorTitle.textContent = "Multiple Recordings Have This Name";
            if (errorDesc) errorDesc.textContent = `More than one recording is named "${decodedHash}". Open Recordings on the home page, choose the recording by its date, and use its Share button for a unique link.`;
            return;
        }

        const matched = matches[0];
        if (!matched) {
            if (errorCard) errorCard.classList.remove('hidden');
            if (errorTitle) errorTitle.textContent = "Clip Does Not Exist";
            if (errorDesc) errorDesc.textContent = byId ? 'The recording in this link was not found in the system.' : `No recording named "${decodedHash}" was found in the system.`;
            return;
        }

        const status = (matched.status || '').toString().toLowerCase();
        const isDeleted = ['deleted', 'removed', 'canceled', 'cancelled'].includes(status) || matched.deleted === true || matched.isDeleted === true;

        if (isDeleted) {
            if (errorCard) errorCard.classList.remove('hidden');
            if (errorTitle) errorTitle.textContent = "Recording Was Deleted";
            if (errorDesc) errorDesc.textContent = `The recording "${matched.recording_name || matched.recordingName || 'Untitled Recording'}" existed previously but has been deleted from storage.`;
            return;
        }

        renderClipDetails(matched);

    } catch (e) {
        console.error("Error loading clip:", e);
        if (loadingEl) loadingEl.classList.add('hidden');
        if (errorCard) errorCard.classList.remove('hidden');
        if (errorTitle) errorTitle.textContent = "Error Loading Clip";
        if (errorDesc) errorDesc.textContent = e.message || "An unexpected error occurred while loading clip details.";
    }
}

function recordingExpiryText(expiresAt) {
    if (!expiresAt) return '';
    const expiryMs = parseRecordingDate(expiresAt)?.getTime();
    if (!Number.isFinite(expiryMs)) return '';
    const remaining = expiryMs - Date.now();
    if (remaining <= 0) return 'Deletion due';
    const days = Math.ceil(remaining / (24 * 3600 * 1000));
    return `Auto-deletes in ${days} ${days === 1 ? 'day' : 'days'}`;
}

function parseRecordingDate(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;

    if (typeof value === 'number' || /^\d+$/.test(String(value).trim())) {
        const numeric = Number(value);
        const timestamp = numeric < 1e12 ? numeric * 1000 : numeric;
        const date = new Date(timestamp);
        return Number.isFinite(date.getTime()) ? date : null;
    }

    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

function recordingDurationText(rec) {
    const minuteFields = ['duration_minutes', 'durationMinutes', 'duration_mins', 'durationMins', 'length_minutes', 'lengthMinutes'];
    const secondsFields = ['duration_seconds', 'durationSeconds'];
    let value;

    for (const field of minuteFields) {
        if (rec[field] !== null && rec[field] !== undefined && String(rec[field]).trim() !== '') {
            value = rec[field];
            break;
        }
    }
    if (value === undefined) {
        for (const field of secondsFields) {
            if (rec[field] !== null && rec[field] !== undefined && String(rec[field]).trim() !== '') {
                const seconds = Number(rec[field]);
                if (Number.isFinite(seconds)) value = Math.round(seconds / 60);
                break;
            }
        }
    }
    if (value === undefined) value = rec.duration ?? rec.length;
    if (value === null || value === undefined || String(value).trim() === '') return '-';

    if (typeof value === 'number' || /^\d+(\.\d+)?$/.test(String(value).trim())) {
        const minutes = Number(value);
        return Number.isFinite(minutes) ? `${minutes} min` : '-';
    }

    const text = String(value).trim();
    return text.replace(/\bminutes?\b/ig, 'min').replace(/\bmins\b/ig, 'min');
}

function renderClipDetails(rec) {
    const contentEl = document.getElementById('clip-content');
    if (contentEl) contentEl.classList.remove('hidden');

    const id = rec.id || rec.jobId;
    const recName = rec.recording_name || rec.recordingName || 'Untitled Recording';
    const createdAt = rec.created_at || rec.createdAt || rec.startTime || rec.start_time || rec.started_at;
    const createdDate = parseRecordingDate(createdAt);
    const views = Number(rec.download_count || rec.downloadCount || 0) + Number(rec.watch_count || rec.watchCount || 0);

    const headerName = document.getElementById('clip-header-name');
    if (headerName) {
        headerName.textContent = recName;
        headerName.classList.remove('hidden');
    }

    const titleEl = document.getElementById('clip-title');
    if (titleEl) titleEl.textContent = recName;

    const kindBadgeEl = document.getElementById('clip-kind-badge');
    if (kindBadgeEl) kindBadgeEl.classList.toggle('hidden', !['clip', 'buffer_clip'].includes(String(rec.job_type || '').toLowerCase()));

    document.title = `View ${recName} on RecordSB`;

    const dateEl = document.getElementById('clip-date');
    if (dateEl) {
        dateEl.textContent = createdDate ? createdDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '-';
    }

    const timeEl = document.getElementById('clip-time');
    if (timeEl) timeEl.textContent = createdDate ? createdDate.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }) : '-';

    const durationEl = document.getElementById('clip-duration');
    if (durationEl) durationEl.textContent = recordingDurationText(rec);

    const autodeleteEl = document.getElementById('clip-autodelete');
    if (autodeleteEl) {
        const expiryText = recordingExpiryText(rec.expires_at);
        autodeleteEl.textContent = expiryText;
        autodeleteEl.classList.toggle('hidden', !expiryText);
    }

    const viewsEl = document.getElementById('clip-views');
    if (viewsEl) viewsEl.textContent = views;

    const actionButtonsContainer = document.getElementById('clip-action-buttons');
    const buttonsHtml = `
        <button class="action-share inline-flex items-center px-3 py-2 border border-gray-300 text-xs font-medium rounded-md shadow-sm text-gray-700 bg-white hover:bg-gray-50 focus:outline-none">
            <svg aria-hidden="true" class="w-4 h-4 mr-1.5" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" clip-rule="evenodd" d="M1 18.5088C1 13.1679 4.90169 8.77098 9.99995 7.84598V5.51119C9.99995 3.63887 12.1534 2.58563 13.6313 3.73514L21.9742 10.224C23.1323 11.1248 23.1324 12.8752 21.9742 13.7761L13.6314 20.2649C12.1534 21.4144 10 20.3612 10 18.4888V16.5189C7.74106 16.9525 5.9625 18.1157 4.92778 19.6838C4.33222 20.5863 3.30568 20.7735 2.55965 20.5635C1.80473 20.3511 1.00011 19.6306 1 18.5088ZM12.4034 5.31385C12.2392 5.18613 11.9999 5.30315 11.9999 5.51119V9.41672C11.9999 9.55479 11.8873 9.66637 11.7493 9.67008C8.09094 9.76836 4.97774 12.0115 3.66558 15.1656C3.46812 15.6402 3.31145 16.1354 3.19984 16.6471C3.07554 17.217 3.00713 17.8072 3.00053 18.412C3.00018 18.4442 3 18.4765 3 18.5088C3.00001 18.6437 3.18418 18.6948 3.25846 18.5822C3.27467 18.5577 3.29101 18.5332 3.30747 18.5088C3.30748 18.5088 3.30746 18.5088 3.30747 18.5088C3.63446 18.0244 4.01059 17.5765 4.42994 17.168C4.71487 16.8905 5.01975 16.6313 5.34276 16.3912C7.05882 15.1158 9.28642 14.3823 11.7496 14.3357C11.8877 14.3331 12 14.4453 12 14.5834V18.4888C12 18.6969 12.2393 18.8139 12.4035 18.6862L20.7463 12.1973C20.875 12.0973 20.875 11.9028 20.7463 11.8027L12.4034 5.31385Z" fill="currentColor"/></svg>
            Share
        </button>
        <button class="action-download inline-flex items-center px-4 py-2 border border-transparent text-xs font-medium rounded-md shadow-sm text-white bg-blue-600 hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-500">
            <svg aria-hidden="true" class="w-4 h-4 mr-1.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>
            Download
        </button>
    `;

    if (actionButtonsContainer) {
        actionButtonsContainer.innerHTML = buttonsHtml;
        const shareButton = actionButtonsContainer.querySelector('.action-share');
        const downloadButton = actionButtonsContainer.querySelector('.action-download');
        shareButton.addEventListener('click', () => copyShareLink(shareButton, id));
        downloadButton.addEventListener('click', () => downloadRecording(downloadButton, id, recName));
    }

    loadVideoPreview(id);
}

async function loadVideoPreview(id) {
    const loadingEl = document.getElementById('preview-loading');
    const loadingMessageEl = document.getElementById('preview-loading-message');
    const spinnerEl = document.getElementById('preview-loading-spinner');
    const videoEl = document.getElementById('clip-video-player');
    if (!loadingEl || !videoEl) return;

    loadingEl.classList.remove('hidden');
    if (spinnerEl) spinnerEl.classList.remove('hidden');
    if (loadingMessageEl) loadingMessageEl.textContent = 'Loading video stream...';
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();

    try {
        const res = await apiCall(`/watch/${id}`);
        if (!res.ok) throw new Error("Failed to get watch URL");
        const data = await res.json();
        if (!data.url) throw new Error("No watch URL returned");

        const viewsEl = document.getElementById('clip-views');
        if (viewsEl && data.view_count != null) viewsEl.textContent = data.view_count;
        const hideLoading = () => {
            loadingEl.classList.add('hidden');
        };
        videoEl.onerror = () => {
            if (spinnerEl) spinnerEl.classList.add('hidden');
            if (loadingMessageEl) loadingMessageEl.textContent = 'Preview unavailable. Use Download to view this recording.';
        };
        videoEl.onloadedmetadata = hideLoading;
        videoEl.onloadeddata = hideLoading;
        videoEl.src = data.url;
        videoEl.load();
    } catch (e) {
        console.error("Preview load error:", e);
        if (spinnerEl) spinnerEl.classList.add('hidden');
        if (loadingMessageEl) loadingMessageEl.textContent = 'Preview unavailable. Use Download to view this recording.';
    }
}

window.downloadRecording = async function(btnEl, id, suggestedName) {
    if (!id) return showTooltip(btnEl, 'Missing recording id');
    
    try {
        const res = await apiCall(`/download/${id}`);
        if (!res.ok) {
            let msg = 'Download failed';
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch(e) {}
            showTooltip(btnEl, 'Download failed: ' + msg);
            return;
        }
        const data = await res.json();
        if (!data.url) { 
            showTooltip(btnEl, 'Failed to get download URL'); 
            return; 
        }
        const viewsEl = document.getElementById('clip-views');
        if (viewsEl && data.view_count != null) viewsEl.textContent = data.view_count;
        window.location.href = data.url;
    } catch (e) {
        console.error('Download error', e);
        showTooltip(btnEl, 'Download failed: ' + (e.message || e));
    }
};

window.copyShareLink = function(el, id) {
    const password = getStoredPassword();
    if (!password) {
        showTooltip(el, 'Please log in before sharing.');
        return;
    }
    // User passwords are four characters; admin passwords end with -<user password>.
    const encodedPassword = encodePassword(password.slice(-4));
    if (!id) return showTooltip(el, 'Missing recording id');
    const url = `https://recordsb.github.io/cc/clip.html#id:${encodeURIComponent(id)}?pw=${encodeURIComponent(encodedPassword)}`;
    navigator.clipboard.writeText(url).then(() => {
        showTooltip(el, 'Share Link Copied!');
    }).catch(err => {
        console.error('Failed to copy: ', err);
    });
};

function showTooltip(el, message) {
    // NOTE: this element is styled entirely with inline styles, never
    // Tailwind utility classes. Tailwind's CDN/JIT compiler only generates
    // CSS for classes it can find while scanning the page's HTML/DOM - it
    // does not reliably pick up class names that only ever appear as
    // strings inside an external .js file. That's why this used to be
    // unstyled on first use (CSS not generated in time) and only looked
    // right from the second click onward (by then the CDN had caught up).
    // Inline styles apply synchronously and never depend on that scan.
    let tooltip = document.getElementById('recordsb-tooltip');
    if (!tooltip) {
        tooltip = document.createElement('div');
        tooltip.id = 'recordsb-tooltip';
        document.body.appendChild(tooltip);
    }

    tooltip.style.cssText = `
        position: fixed;
        top: -9999px;
        left: -9999px;
        z-index: 9999;
        box-sizing: border-box;
        display: block;
        width: max-content;
        max-width: 260px;
        margin: 0;
        padding: 6px 10px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
        font-size: 12px;
        font-weight: 500;
        line-height: 1.3;
        color: #374151;
        background-color: #ffffff;
        border: 1px solid #d1d5db;
        border-radius: 6px;
        box-shadow: 0 2px 8px rgba(0,0,0,0.12);
        white-space: normal;
        text-align: center;
        pointer-events: none;
        opacity: 0;
        transition: opacity 150ms ease;
    `;

    tooltip.textContent = message;

    // `position: fixed` anchors to the viewport, not to the button, so a
    // one-time position calculation goes stale the instant the page
    // scrolls - the button moves with the content, the tooltip doesn't.
    // Recomputing on every scroll/resize keeps it glued to the button.
    function positionTooltip() {
        const btnRect = el.getBoundingClientRect();
        const tipRect = tooltip.getBoundingClientRect();

        let left = btnRect.left + (btnRect.width / 2) - (tipRect.width / 2);
        left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));

        let top = btnRect.bottom + 8;
        // Flip above the button if there's no room below it.
        if (top + tipRect.height > window.innerHeight - 8) {
            top = btnRect.top - tipRect.height - 8;
        }

        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
    }

    // Wait a frame so the browser has actually laid the element out with
    // its new text/width before we measure and position it - this is what
    // guarantees correct centering on the very first click, not just the
    // second one.
    requestAnimationFrame(() => {
        positionTooltip();
        tooltip.style.opacity = '1';
    });

    // Throttle scroll/resize repositioning to one update per frame.
    // `capture: true` on window catches scroll events fired on any
    // scrollable container on the page, not just the window itself
    // (scroll events don't bubble, but the capture phase still reaches
    // window on the way down).
    let repositionQueued = false;
    function onViewportChange() {
        if (repositionQueued) return;
        repositionQueued = true;
        requestAnimationFrame(() => {
            positionTooltip();
            repositionQueued = false;
        });
    }

    if (tooltip._cleanupListeners) tooltip._cleanupListeners();
    window.addEventListener('scroll', onViewportChange, { passive: true, capture: true });
    window.addEventListener('resize', onViewportChange, { passive: true });
    tooltip._cleanupListeners = () => {
        window.removeEventListener('scroll', onViewportChange, { capture: true });
        window.removeEventListener('resize', onViewportChange);
    };

    // Clear existing timeout to handle rapid button clicks correctly
    if (tooltip._hideTimeout) clearTimeout(tooltip._hideTimeout);
    tooltip._hideTimeout = setTimeout(() => {
        tooltip.style.opacity = '0';
        if (tooltip._cleanupListeners) {
            tooltip._cleanupListeners();
            tooltip._cleanupListeners = null;
        }
    }, 2000);
}

function escapeHtml(unsafe) {
    if (unsafe === null || unsafe === undefined) return '';
    return unsafe.toString().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}
