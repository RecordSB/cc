// MAIN JAVASCRIPT LOGIC (extracted and cleaned)

// Helper functions for base64 encoding/decoding of stored password
function encodePassword(pw) {
    if (!pw) return '';
    try { return btoa(encodeURIComponent(pw)); } catch (e) { return pw; }
}
function decodePassword(encoded) {
    if (!encoded) return '';
    try { return decodeURIComponent(atob(encoded)); } catch (e) { return encoded; }
}

// ==========================================
// Configuration & State
// ==========================================
const WORKER_URL = "https://church-recorder-worker.tarstco.workers.dev";

let currentPassword = null;
let currentRole = null;
let currentJobId = null;
let statusInterval = null;
let countdownInterval = null;
let activeJobData = null;
let activeRecordingsMap = {}; // id -> recording data for active cards
let activeCountdownInterval = null;
let activeRefreshTimeout = null; // re-polls while an active recording is being saved
let bufferStatusData = null;
let clipPollingInterval = null;
let bufferSectionOpen = false;

// ==========================================
// Login attempt / lockout helpers (localStorage)
// ==========================================
const ATTEMPTS_KEY = 'recordsb_failed_attempts';
const LOCK_KEY = 'recordsb_lockout_until';
const LOCK_DURATION_MS = 24 * 60 * 60 * 1000; // 24 hours
const LOCK_THRESHOLD = 5; // after more than this many failures user will be locked out

function getFailedAttempts() {
	return parseInt(localStorage.getItem(ATTEMPTS_KEY) || '0', 10) || 0;
}
function setFailedAttempts(n) {
	localStorage.setItem(ATTEMPTS_KEY, String(n));
}
function incrementFailedAttempts() {
	const n = getFailedAttempts() + 1;
	setFailedAttempts(n);
	return n;
}
function clearFailedAttempts() {
	localStorage.removeItem(ATTEMPTS_KEY);
	localStorage.removeItem(LOCK_KEY);
}
function getLockoutUntil() {
	return parseInt(localStorage.getItem(LOCK_KEY) || '0', 10) || 0;
}
function setLockoutUntil(ts) {
	localStorage.setItem(LOCK_KEY, String(ts));
}
function isLockedOut() {
	const until = getLockoutUntil();
	if (!until) return false;
	if (Date.now() >= until) { clearFailedAttempts(); return false; }
	return true;
}
function lockoutRemainingMs() {
	const until = getLockoutUntil();
	return Math.max(0, until - Date.now());
}
function formatLockoutTime(ms) {
	const mins = Math.ceil(ms / 60000);
	if (mins >= 60) {
		const h = Math.floor(mins / 60);
		const m = mins % 60;
		return `${h}h ${m}m`;
	}
	if (mins > 0) return `${mins}m`;
	return '<1m';
}
function showLockoutScreen(msRemaining) {
	const loginScreen = document.getElementById('login-screen');
	if (!loginScreen) return;
	loginScreen.innerHTML = `
		<div class="flex items-center justify-center min-h-screen">
			<div class="bg-white p-8 rounded-xl shadow-lg max-w-sm w-full text-center">
				<h2 class="text-xl font-bold text-red-700">Too Many Failed Attempts</h2>
				<p class="mt-4 text-sm text-gray-700">You have been locked out due to multiple incorrect password attempts.</p>
				<p class="mt-2 text-sm text-gray-500">Try again in ${formatLockoutTime(msRemaining)}.</p>
			</div>
		</div>
	`;
}

// ==========================================
// Initialization
// ==========================================
// M/D/YY, the date format used in recording names (also by weekly schedules on the server)
function formatShortDate(date) {
	return `${date.getMonth() + 1}/${date.getDate()}/${String(date.getFullYear()).slice(-2)}`;
}

function updateRecordingNamePlaceholders() {
	const now = new Date();
	const daysUntilSunday = (7 - now.getDay()) % 7;
	for (const id of ['recording-name', 'clip-recording-name']) {
		const sunday = new Date(now);
		// Normal recordings roll forward at 10 AM; buffer recordings keep Sunday all day.
		const useNextWeek = id === 'recording-name' && daysUntilSunday === 0 && now.getHours() >= 10;
		sunday.setDate(now.getDate() + daysUntilSunday + (useNextWeek ? 7 : 0));
		const date = formatShortDate(sunday);
		const input = document.getElementById(id);
		if (input) input.placeholder = `e.g. 10AM ${date}`;
	}
}

// Recording-name rules: spaces become '_', no leading/trailing space or underscore
function cleanRecordingName(value) {
	return (value || '').replace(/^[_\s]+|[_\s]+$/g, '').replace(/[\s_]+/g, '_');
}

function attachRecordingNameRules(input, onChange) {
	if (!input) return;
	input.addEventListener('keydown', (e) => {
		if (e.key === ' ') {
			// prevent space; insert '_' unless at start
			e.preventDefault();
			const el = e.target;
			const pos = el.selectionStart || 0;
			if (pos === 0) return; // don't insert at start
			const val = el.value || '';
			// insert '_' at cursor
			el.value = val.slice(0, pos) + '_' + val.slice(pos);
			el.setSelectionRange(pos + 1, pos + 1);
			if (onChange) onChange();
		}
	});
	input.addEventListener('input', (e) => {
		e.target.value = cleanRecordingName(e.target.value);
		if (onChange) onChange();
	});
}

document.addEventListener("DOMContentLoaded", () => {
	updateRecordingNamePlaceholders();
	setInterval(updateRecordingNamePlaceholders, 60 * 1000);
	window.addEventListener('focus', updateRecordingNamePlaceholders);

	// If the URL contains the timeout marker, show a distinct message on the login screen
	if (window.location.href && window.location.href.includes('something-went-wrong')) {
		const loginErr = document.getElementById('login-error');
		if (loginErr) {
			loginErr.textContent = 'Something went wrong while connecting — please try again.';
			loginErr.classList.remove('hidden');
		}
	}

	// If locked out via localStorage, show lockout screen and stop initializing
	if (isLockedOut()) {
		showLockoutScreen(lockoutRemainingMs());
		return;
	}
	// Attempt silent auto-login from local storage before showing login screen.
	const rawSaved = localStorage.getItem('recordsb_password');
	const savedPassword = decodePassword(rawSaved);
	if (savedPassword) {
		(async () => {
			try {
				currentPassword = savedPassword;
				const recRes = await apiCall("/recordings");
				if (!recRes.ok) throw new Error("Saved password rejected");
				const logRes = await apiCall("/logs?limit=1");
				if (logRes.status === 200) currentRole = "admin";
				else if (logRes.status === 403) currentRole = "user";
				else throw new Error("Unexpected role response");
				showMainApp();
				return;
			} catch (e) {
				// Saved password is stale or server unreachable — fall through to login screen
				currentPassword = null;
				localStorage.removeItem('recordsb_password');
			}
		})();
	}

	const loginForm = document.getElementById("login-form");
	if (loginForm) loginForm.addEventListener("submit", handleLogin);

	const navRecordings = document.getElementById("nav-recordings");
	if (navRecordings) navRecordings.addEventListener("click", () => switchTab('recordings'));
	const navAdmin = document.getElementById("nav-admin");
	if (navAdmin) navAdmin.addEventListener("click", () => switchTab('admin'));

	const scheduleForm = document.getElementById("schedule-form");
	if (scheduleForm) scheduleForm.addEventListener("submit", handleScheduleRecording);

	const durationInput = document.getElementById("duration");
	if (durationInput) durationInput.addEventListener("input", updateDurationHelper);

	const startNowCheckbox = document.getElementById("start-now");
	if (startNowCheckbox) {
		startNowCheckbox.addEventListener("change", (e) => {
			const timeInput = document.getElementById("start-time");
			if (!timeInput) return;
			timeInput.disabled = e.target.checked;
			if (e.target.checked) timeInput.value = '';
		});
	}

	const cancelBtn = document.getElementById('btn-cancel-recording');
	// per-card cancel handlers are attached dynamically; keep legacy element removal if present
	if (cancelBtn) cancelBtn.addEventListener('click', cancelRecording);

	// enforce recording-name rules: spaces -> '_', no leading/trailing space or underscore
	attachRecordingNameRules(document.getElementById('recording-name'));

	initWeeklySchedules();

	const btnRefreshLogs = document.getElementById('btn-refresh-logs');
	if (btnRefreshLogs) btnRefreshLogs.addEventListener('click', loadLogs);
	const logFilter = document.getElementById('log-filter');
	if (logFilter) logFilter.addEventListener('change', loadLogs);

	updateDurationHelper();

	const clipStartInput = document.getElementById('clip-start');
	if (clipStartInput) {
		clipStartInput.addEventListener('input', () => {
			updateClipSelection();
			checkGapWarning();
		});
	}
	const clipDurationInput = document.getElementById('clip-duration');
	if (clipDurationInput) {
		clipDurationInput.addEventListener('input', () => {
			updateClipSelection();
			checkGapWarning();
		});
	}
	 document.querySelectorAll('.clip-preset').forEach(button => {
		button.addEventListener('click', () => setClipPreset(parseInt(button.dataset.minutesAgo, 10)));
	});
});

// ==========================================
// API Helper
// ==========================================
async function apiCall(endpoint, method = "GET", body = null) {
	const headers = { "Content-Type": "application/json" };
	if (currentPassword) headers["X-Password"] = currentPassword;

	const options = { method, headers };
	if (body) options.body = JSON.stringify(body);

	const response = await fetch(`${WORKER_URL}${endpoint}`, options);

	if (!response.ok && response.status !== 401 && response.status !== 403) {
		let errorMsg = response.statusText || "Request failed";
		try {
			const errData = await response.json();
			if (errData && errData.error) errorMsg = errData.error;
		} catch (e) {}
		throw new Error(errorMsg);
	}

	return response;
}

// ==========================================
// Authentication
// ==========================================
async function handleLogin(e) {
	e.preventDefault();
	const pwdInput = document.getElementById("password").value;
	const errorEl = document.getElementById("login-error");
	const submitBtn = document.getElementById("login-submit");

	if (errorEl) errorEl.classList.add("hidden");
	if (submitBtn) {
		submitBtn.disabled = true;
		submitBtn.textContent = "Logging in...";
	}

	let loginFinished = false;
	const loginTimeout = setTimeout(() => {
		if (!loginFinished) {
			// append marker to URL and reload
			const marker = 'something-went-wrong';
			if (!window.location.href.includes(marker)) {
				window.location.href = window.location.href + (window.location.hash ? '' : '') + '#' + marker;
			} else {
				window.location.reload();
			}
		}
	}, 10000);

	try {
		currentPassword = pwdInput;

		const recRes = await apiCall("/recordings");
		if (recRes.status === 401) {
			// Backend indicates wrong password — increment local failure counter
			currentPassword = null;
			const attempts = incrementFailedAttempts();
			// remaining attempts before lockout (lockout occurs after > LOCK_THRESHOLD)
			const remaining = (LOCK_THRESHOLD + 1) - attempts;
			if (attempts > LOCK_THRESHOLD) {
				// lock out for 24 hours
				setLockoutUntil(Date.now() + LOCK_DURATION_MS);
				loginFinished = true;
				clearTimeout(loginTimeout);
				showLockoutScreen(lockoutRemainingMs());
				if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Log In"; }
				return;
			} else {
				if (attempts >= 2 && attempts <= LOCK_THRESHOLD) {
					if (errorEl) {
						errorEl.textContent = `${remaining} password attempts left.`;
						errorEl.classList.remove('hidden');
					}
				} else {
					if (errorEl) {
						errorEl.textContent = 'Incorrect password. Please try again.';
						errorEl.classList.remove('hidden');
					}
				}
				loginFinished = true;
				clearTimeout(loginTimeout);
				if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = "Log In"; }
				return;
			}
		}
		if (!recRes.ok) throw new Error("Failed to authenticate with the server.");

		const logRes = await apiCall("/logs?limit=1");
		if (logRes.status === 200) {
			currentRole = "admin";
		} else if (logRes.status === 403) {
			currentRole = "user";
		} else {
			throw new Error("Unexpected role verification response.");
		}

		// successful authentication — reset local failed-attempts state
		clearFailedAttempts();

		// Persist the password locally so editor.html, live.html, and clip.html don't require re-login.
		const encodedPw = encodePassword(pwdInput);
		localStorage.setItem('recordsb_password', encodedPw);

		showMainApp();

		loginFinished = true;
		clearTimeout(loginTimeout);
	} catch (error) {
		currentPassword = null;
		if (errorEl) {
			errorEl.textContent = error.message || String(error);
			errorEl.classList.remove("hidden");
		}
	} finally {
		loginFinished = true;
		clearTimeout(loginTimeout);
		if (submitBtn) {
			submitBtn.disabled = false;
			submitBtn.textContent = "Log In";
		}
	}
}

// ==========================================
// Main App & Navigation
// ==========================================
function showMainApp() {
	const loginScreen = document.getElementById("login-screen");
	const mainApp = document.getElementById("main-app");
	if (loginScreen) loginScreen.classList.add("hidden");
	if (mainApp) mainApp.classList.remove("hidden");

	const mainNav = document.getElementById("main-nav");
	const navAdmin = document.getElementById("nav-admin");
	if (currentRole === "admin") {
		if (mainNav) mainNav.classList.remove("hidden");
		if (navAdmin) {
			navAdmin.classList.remove("hidden");
			navAdmin.classList.add("inline-block");
		}
	} else {
		// hide the entire recordings/admin switcher for non-admin users
		if (mainNav) mainNav.classList.add("hidden");
	}

	switchTab('recordings');
	loadRecordings();
	loadPriorityAvailability();

	const returnParams = new URLSearchParams(window.location.search);
	if (returnParams.get('openBuffer') === '1' && !bufferSectionOpen) {
		toggleBufferSection();
	}
}

// Only show the Priority checkbox when the server has the cloud backup configured
async function loadPriorityAvailability() {
	try {
		const res = await apiCall("/health");
		const data = await res.json();
		const row = document.getElementById("priority-row");
		if (row) row.classList.toggle("hidden", !data.priority_enabled);
	} catch (e) { /* leave it hidden */ }
}

function priorityBadgeHtml(rec) {
	return rec.priority ? '<span class="ml-1.5 badge badge-priority">Priority</span>' : '';
}

// Recordings created automatically by a weekly schedule (Admin > Scheduled Recordings)
function weeklyBadgeHtml(rec) {
	return rec.weekly_schedule_id ? '<span class="ml-1.5 badge badge-weekly" title="Scheduled automatically every week">Weekly</span>' : '';
}

// What the cloud backup concluded, worded for people. Shared by recording rows and the admin logs.
function cloudVerdictNote(verdict, reason) {
	if (verdict === 'pi_ok') return { text: 'Cloud backup not needed: the Pi recorded everything', tone: 'text-green-700', level: 'success' };
	if (verdict === 'backup_uploaded') return { text: `Cloud backup saved: ${reason || ''}`, tone: 'text-amber-700', level: 'warning' };
	if (verdict === 'backup_failed') return { text: `Cloud backup failed: ${reason || ''}`, tone: 'text-red-600', level: 'error' };
	if (verdict === 'cancelled') return { text: 'Cloud backup cancelled', tone: 'text-gray-500', level: 'info' };
	return { text: '', tone: 'text-gray-500', level: null };
}

// One line explaining what the cloud backup did, plus whether a separate backup copy can be downloaded.
// The note is admin-only and is also written to the logs; it's dropped once the recording is deleted.
function cloudBackupInfo(rec) {
	const c = rec.cloud || {};
	const r = c.result || {};
	const status = ((rec.status || '') + '').toLowerCase();
	let text = '', tone = 'text-gray-500';
	if (['deleted', 'removed', 'canceled', 'cancelled'].includes(status)) {
		// nothing left to describe
	} else if (c.state === 'resolved') {
		({ text, tone } = cloudVerdictNote(r.verdict, r.reason));
	} else if (c.state === 'schedule_failed') { text = `Cloud backup couldn't be scheduled: ${c.error || ''}`; tone = 'text-red-600'; }
	else if (c.state === 'no_result') { text = c.error || 'Cloud backup never reported back'; tone = 'text-red-600'; }
	else if (c.state === 'scheduled') { text = 'Cloud backup scheduled'; }
	// A separate "Backup" button only when the backup isn't already the main file
	const hasSeparateBackup = !!rec.backup_key && rec.r2_key !== rec.backup_key && rec.status !== 'deleted';
	return { html: text && currentRole === 'admin' ? `<p class="text-xs ${tone} mt-1">${escapeHtml(text)}</p>` : '', hasSeparateBackup };
}

function switchTab(tabId) {
	const recTab = document.getElementById("tab-recordings");
	const adminTab = document.getElementById("tab-admin");
	if (recTab) recTab.classList.toggle("hidden", tabId !== 'recordings');
	if (adminTab) adminTab.classList.toggle("hidden", tabId !== 'admin');

	const navRec = document.getElementById("nav-recordings");
	const navAdmin = document.getElementById("nav-admin");
	if (navRec) {
		if (tabId === 'recordings') {
			navRec.classList.add("bg-white", "shadow", "text-gray-900");
			navRec.classList.remove("text-gray-600");
			if (navAdmin) { navAdmin.classList.remove("bg-white", "shadow", "text-gray-900"); navAdmin.classList.add("text-gray-600"); }
		} else {
			navRec.classList.remove("bg-white", "shadow", "text-gray-900");
			navRec.classList.add("text-gray-600");
		}
	}
	if (navAdmin) {
		if (tabId === 'admin') {
			navAdmin.classList.add("bg-white", "shadow", "text-gray-900");
			navAdmin.classList.remove("text-gray-600");
			if (navRec) { navRec.classList.remove("bg-white", "shadow", "text-gray-900"); navRec.classList.add("text-gray-600"); }
		} else {
			navAdmin.classList.remove("bg-white", "shadow", "text-gray-900");
			navAdmin.classList.add("text-gray-600");
		}
	}

	if (tabId === 'admin') {
		loadLogs();
		loadAdminRecordings();
		loadSchedules();
	}
}

// ==========================================
// Buffer / Clip Recovery
// ==========================================

function toggleBufferSection() {
	const section = document.getElementById('buffer-section');
	const chevron = document.getElementById('buffer-chevron');
	if (!section) return;
	bufferSectionOpen = !bufferSectionOpen;
	section.classList.toggle('hidden', !bufferSectionOpen);
	if (chevron) chevron.style.transform = bufferSectionOpen ? 'rotate(180deg)' : '';
	if (bufferSectionOpen) loadBufferStatus();
}

async function loadBufferStatus() {
	const dotEl = document.getElementById('buffer-status-dot');
	const textEl = document.getElementById('buffer-status-text');
	const submitBtn = document.getElementById('clip-submit');
	const previewBtn = document.getElementById('clip-preview');
	const formInputIds = ['clip-recording-name', 'clip-start', 'clip-duration'];

	try {
		const res = await apiCall('/buffer/status');
		if (!res.ok) throw new Error('Failed to fetch buffer status');
		const data = await res.json();
		bufferStatusData = data;

		const running = data.running === true;
		const hoursAvail = data.hours_available || 0;

		if (dotEl) {
			dotEl.className = `inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 ${running ? 'bg-green-500' : 'bg-red-500'}`;
		}
		if (textEl) {
			if (running) {
				const h = Math.floor(hoursAvail);
				const m = Math.round((hoursAvail - h) * 60);
				const parts = [];
				if (h > 0) parts.push(`${h}h`);
				if (m > 0 || h === 0) parts.push(`${m}m`);
				textEl.textContent = `Buffer active — last ${parts.join(' ')} available`;
				textEl.className = 'text-sm text-green-700 font-medium';
			} else {
				textEl.textContent = 'Buffer offline — usable footage may still be available';
				textEl.className = 'text-sm text-red-600 font-medium';
			}
		}

		formInputIds.forEach(id => {
			const el = document.getElementById(id);
			if (el) el.disabled = !running;
		});
		document.querySelectorAll('.clip-preset').forEach(button => button.disabled = !running);
		if (submitBtn) submitBtn.disabled = !running;
		if (previewBtn) previewBtn.disabled = !running;

		if (running) {
			const startEl = document.getElementById('clip-start');
			const durationEl = document.getElementById('clip-duration');
			if (startEl && !startEl.value) setClipPreset(durationEl?.value ? 60 : 60);
			updateClipSelection();
		}
		restoreClipPreviewState();

	} catch (e) {
		if (dotEl) dotEl.className = 'inline-block w-2.5 h-2.5 rounded-full flex-shrink-0 bg-gray-400';
		if (textEl) { textEl.textContent = 'Could not reach buffer status'; textEl.className = 'text-sm text-gray-500'; }
	}
}

function formatLocalDateTimeValue(ms) {
	const d = new Date(ms);
	const pad = n => String(n).padStart(2, '0');
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function getClipSelection() {
	const startEl = document.getElementById('clip-start');
	const durationEl = document.getElementById('clip-duration');
	const startMs = startEl?.value ? new Date(startEl.value).getTime() : NaN;
	const duration = durationEl?.value ? parseInt(durationEl.value, 10) : NaN;
	return { startMs, duration, endMs: isFinite(startMs) && isFinite(duration) ? startMs + duration * 60000 : NaN };
}

function getBufferBounds() {
	let oldest = bufferStatusData?.oldest_segment_ts ? Date.parse(bufferStatusData.oldest_segment_ts) : NaN;
	if (!isFinite(oldest) && bufferStatusData?.hours_available) {
		oldest = Date.now() - bufferStatusData.hours_available * 3600000;
	}
	return { oldest: isFinite(oldest) ? oldest : null, now: Date.now() };
}

function setClipPreset(minutesAgo) {
	const durationEl = document.getElementById('clip-duration');
	const durationMinutes = minutesAgo;
	if (durationEl) durationEl.value = String(durationMinutes);

	const startEl = document.getElementById('clip-start');
	if (!startEl) return;
	const target = Date.now() - minutesAgo * 60000;
	const { oldest } = getBufferBounds();
	const latest = Date.now() - durationMinutes * 60000;
	const lowerBound = oldest || target;
	const constrained = latest < lowerBound ? lowerBound : Math.max(lowerBound, Math.min(target, latest));
	startEl.value = formatLocalDateTimeValue(constrained);
	updateClipSelection();
	checkGapWarning();
}

function updateClipSelection() {
	const startEl = document.getElementById('clip-start');
	const durationEl = document.getElementById('clip-duration');
	const helperEl = document.getElementById('clip-start-helper');
	const summaryEl = document.getElementById('clip-range-summary');
	const previewBtn = document.getElementById('clip-preview');
	const submitBtn = document.getElementById('clip-submit');
	if (!startEl || !durationEl) return;

	const duration = parseInt(durationEl.value, 10);
	const validDuration = isFinite(duration) && duration >= 1 && duration <= 180;
	const { oldest, now } = getBufferBounds();
	const latest = now - (validDuration ? duration * 60000 : 0);

	if (oldest) startEl.min = formatLocalDateTimeValue(oldest);
	startEl.max = formatLocalDateTimeValue(latest);

	const { startMs, endMs } = getClipSelection();
	let valid = validDuration && isFinite(startMs) && isFinite(endMs);
	let message = '';

	if (valid && oldest && startMs < oldest) {
		valid = false;
		message = 'The clip start is before available buffer footage.';
	}
	if (valid && endMs > now + 1000) {
		valid = false;
		message = 'The clip would end in the future. Choose an earlier start.';
	}

	if (valid) {
		const startText = new Date(startMs).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const endText = new Date(endMs).toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
		const sameDay = new Date(startMs).toDateString() === new Date(endMs).toDateString();
		const endLabel = sameDay
			? new Date(endMs).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
			: endText;
		if (helperEl) helperEl.textContent = '';
		if (summaryEl) summaryEl.textContent = '';
	} else {
		if (helperEl) helperEl.textContent = message || 'Choose a valid start time and duration.';
		if (summaryEl) summaryEl.textContent = '';
	}

	document.querySelectorAll('.clip-preset').forEach(button => {
		const mins = parseInt(button.dataset.minutesAgo, 10);
		const target = Date.now() - mins * 60000;
		button.classList.toggle('bg-blue-50', valid && Math.abs(startMs - target) < 60000);
		button.classList.toggle('border-blue-500', valid && Math.abs(startMs - target) < 60000);
		button.classList.toggle('text-blue-700', valid && Math.abs(startMs - target) < 60000);
	});

	if (previewBtn) previewBtn.disabled = !valid || bufferStatusData?.running !== true;
	if (submitBtn && bufferStatusData?.running === true) submitBtn.disabled = !valid;
	return valid;
}

function checkGapWarning() {
	const warningEl = document.getElementById('buffer-gap-warning');
	if (!warningEl || !bufferStatusData) return;

	const { startMs, endMs } = getClipSelection();
	if (!isFinite(startMs) || !isFinite(endMs)) {
		warningEl.classList.add('hidden');
		return;
	}

	const overlaps = (bufferStatusData.gaps || []).some(gap => {
		try {
			return new Date(gap.start).getTime() < endMs && new Date(gap.end).getTime() > startMs;
		} catch (e) { return false; }
	});

	warningEl.classList.toggle('hidden', !overlaps);
}

function handleClipPreview() {
	if (!updateClipSelection()) return;
	const { startMs, duration } = getClipSelection();
	const name = ((document.getElementById('clip-recording-name') || {}).value || '').trim();
	const params = new URLSearchParams({
		start: String(Math.round(startMs)),
		duration: String(duration),
		openBuffer: '1'
	});
	if (name) params.set('name', name);
	window.location.href = `live.html?${params.toString()}`;
}

function restoreClipPreviewState() {
	const params = new URLSearchParams(window.location.search);
	if (!params.has('start') || !params.has('duration')) return;
	const startMs = Number(params.get('start'));
	const duration = Number(params.get('duration'));
	if (!isFinite(startMs) || !isFinite(duration) || duration < 1 || duration > 180) return;

	if (!bufferSectionOpen) toggleBufferSection();
	const startEl = document.getElementById('clip-start');
	const durationEl = document.getElementById('clip-duration');
	const nameEl = document.getElementById('clip-recording-name');
	if (durationEl) durationEl.value = String(duration);
	if (startEl) startEl.value = formatLocalDateTimeValue(startMs);
	if (nameEl && params.has('name')) nameEl.value = params.get('name');
	updateClipSelection();
	checkGapWarning();

	requestAnimationFrame(() => {
		document.getElementById('btn-toggle-buffer')?.scrollIntoView({ block: 'start', behavior: 'smooth' });
	});
}

// ==========================================
// Scheduling Recordings
// ==========================================
function formatDurationText(mins) {
	const hours = Math.floor(mins / 60);
	const remainingMins = mins % 60;
	const parts = [];
	if (hours > 0) parts.push(`${hours} hr${hours > 1 ? 's' : ''}`);
	if (remainingMins > 0 || hours === 0) parts.push(`${remainingMins} min${remainingMins !== 1 ? 's' : ''}`);
	return parts.join(' ');
}

function updateDurationHelper() {
	const el = document.getElementById("duration");
	const helper = document.getElementById("duration-helper");
	if (!el || !helper) return;
	const mins = parseInt(el.value, 10);
	if (isNaN(mins) || mins <= 0) { helper.textContent = ""; return; }
	helper.textContent = `(~ ${formatDurationText(mins)})`;
}

async function handleScheduleRecording(e) {
	e.preventDefault();
	const errorEl = document.getElementById("schedule-error");
	if (errorEl) errorEl.classList.add("hidden");

	const recordingName = (document.getElementById("recording-name") || {}).value || "";
	const sessionName = recordingName; // Session name mirrors recording name implicitly
	const duration = parseInt((document.getElementById("duration") || {}).value, 10);
	const startNow = !!(document.getElementById("start-now") && document.getElementById("start-now").checked);
	const startTimeInput = (document.getElementById("start-time") || {}).value || "";

	if (!recordingName.trim()) return showScheduleError("Recording name cannot be empty.");
	if (isNaN(duration) || duration <= 0) return showScheduleError("Please enter a valid duration in minutes.");

	try {
		const capacity = await checkR2CapacityForNewRecording(duration);
		if (!capacity.ok) {
			showScheduleError(`Not enough R2 space: ${capacity.message}. Ask an admin to delete old recordings or reduce the duration.`);
			return;
		}
	} catch (err) {
		console.error('R2 capacity check failed:', err);
		showScheduleError('Could not verify R2 capacity right now. Please try again.');
		return;
	}

	let startTime;
	if (startNow) startTime = new Date().toISOString();
	else {
		if (!startTimeInput) return showScheduleError("Please select a start time or check 'Start immediately'.");
		startTime = new Date(startTimeInput).toISOString();
		if (new Date(startTime) < new Date()) return showScheduleError("Start time cannot be in the past.");
	}

	const priorityEl = document.getElementById("priority");
	const payload = {
		session_name: sessionName.trim(),
		recording_name: recordingName.trim(),
		start_time: startTime,
		duration_minutes: duration,
		priority: !!(priorityEl && priorityEl.checked)
	};

	const submitBtn = document.getElementById("schedule-submit");
	if (submitBtn) submitBtn.disabled = true;

	try {
		const res = await apiCall("/record", "POST", payload);
		if (!res.ok) throw new Error("Failed to schedule recording");
		const data = await res.json();

		const form = document.getElementById("schedule-form"); if (form) form.reset();
		const helper = document.getElementById("duration-helper"); if (helper) helper.textContent = "";
		const timeInput = document.getElementById("start-time"); if (timeInput) timeInput.disabled = false;

		// refresh list to show any active recordings (including this new job)
		loadRecordings();

	} catch (error) {
		showScheduleError(error.message || String(error));
	} finally {
		if (submitBtn) submitBtn.disabled = false;
	}
}

function showScheduleError(msg) {
	const el = document.getElementById("schedule-error");
	if (!el) return;
	el.textContent = msg;
	el.classList.remove("hidden");
}

// ==========================================
// Status & Polling Logic
// ==========================================
const SVGS = {
    pending: `<svg class="h-8 w-8 text-blue-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M12 6v6h4.5m4.5 0a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>`,
    recording: `<div class="relative"><svg class="h-8 w-8 text-red-600" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M15.75 10.5l4.72-4.72a.75.75 0 011.28.53v11.38a.75.75 0 01-1.28.53l-4.72-4.72M4.5 18.75h9a2.25 2.25 0 002.25-2.25v-9a2.25 2.25 0 00-2.25-2.25h-9A2.25 2.25 0 002.25 7.5v9a2.25 2.25 0 002.25 2.25z" /></svg><span class="absolute -top-1 -right-1 flex h-3 w-3"><span class="animate-ping absolute inline-flex h-full w-full rounded-full bg-red-400 opacity-75"></span><span class="relative inline-flex rounded-full h-3 w-3 bg-red-600"></span></span></div>`,
    spinner: (color) => `<svg class="animate-spin h-8 w-8 ${color}" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24"><circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle><path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l2.647-2.647z"></path></svg>`,
    done: `<svg class="h-8 w-8 text-green-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M9 12.75L11.25 15 15 9.75M21 12a9 9 0 11-18 0 9 9 0 0118 0z" /></svg>`,
    error: `<svg class="h-8 w-8 text-red-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16.667c-.77 1.333.192 3.333 1.732 3z" /></svg>`,
    unknown: `<svg class="h-8 w-8 text-gray-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.5"><path stroke-linecap="round" stroke-linejoin="round" d="M9.879 7.519c1.171-1.025 3.071-1.025 4.242 0 1.172 1.025 1.172 2.687 0 3.712-.203.179-.43.326-.67.442-.745.361-1.45.999-1.45 1.827v.75M21 12a9 9 0 11-18 0 9 9 0 0118 0zm-9 5.25h.008v.008H12v-.008z" /></svg>`
};

function startPolling(jobId) {
	// Legacy single-job polling retained for compatibility but not used for multiple cards.
	currentJobId = jobId;
	if (statusInterval) clearInterval(statusInterval);
	statusInterval = setInterval(fetchStatus, 15000);
}

function stopPolling() {
	if (statusInterval) clearInterval(statusInterval);
	if (activeCountdownInterval) clearInterval(activeCountdownInterval);
	statusInterval = null;
	activeCountdownInterval = null;
	activeJobData = null;
	currentJobId = null;
	activeRecordingsMap = {};
	loadRecordings();
}

async function fetchStatus() {
	if (!currentJobId) return;
	try {
		const res = await apiCall(`/status/${currentJobId}`);
		if (!res.ok) throw new Error("Failed to fetch status");
		const data = await res.json();

		activeJobData = data;
		updateStatusCardData(data);

		const s = (data.status || '').toString().toLowerCase();
		if (['done','error','cancelled','canceled'].includes(s)) stopPolling();
	} catch (e) {
		console.error("Status polling error:", e);
	}
}

	function updateStatusCardData(data) {
    // Note: This function only runs if using the legacy single #status-card approach
	const nameEl = document.getElementById("status-name"); if (nameEl) nameEl.textContent = data.recordingName || data.recording_name || "Unknown Recording";

	const iconEl = document.getElementById("status-icon");
	const labelEl = document.getElementById("status-label");
	const downloadBtn = document.getElementById("btn-status-download");
	const cancelBtn = document.getElementById("btn-cancel-recording");
	const errorText = document.getElementById("status-error-text");
	const progressContainer = document.getElementById("status-progress-container");

	const status = (data.status || '').toString().toLowerCase();

	if (downloadBtn) {
		downloadBtn.classList.add("hidden");
		downloadBtn.style.display = "none";
	}
	if (cancelBtn) cancelBtn.classList.add("hidden");
	if (errorText) errorText.classList.add("hidden");
	if (progressContainer) progressContainer.classList.add("hidden");
	if (iconEl) iconEl.className = "status-icon flex-shrink-0 w-12 h-12 flex items-center justify-center";

	switch(status) {
		case 'pending':
			if (iconEl) iconEl.innerHTML = SVGS.pending;
			if (labelEl) { labelEl.textContent = "Pending"; labelEl.className = "font-medium text-gray-800"; }
			if (cancelBtn) cancelBtn.classList.remove("hidden");
			break;
		case 'recording':
			if (iconEl) iconEl.innerHTML = SVGS.recording;
			if (labelEl) { labelEl.textContent = "Recording Live"; labelEl.className = "font-medium text-red-700"; }
			if (cancelBtn) cancelBtn.classList.remove("hidden");
			if (progressContainer) progressContainer.classList.remove("hidden");
			break;
		case 'uploading':
			if (iconEl) iconEl.innerHTML = SVGS.spinner('text-blue-500');
			if (labelEl) { labelEl.textContent = "Uploading to Storage"; labelEl.className = "font-medium text-blue-700"; }
			break;
		case 'done':
			if (iconEl) iconEl.innerHTML = SVGS.done;
			if (labelEl) { labelEl.textContent = "Done"; labelEl.className = "font-medium text-green-700"; }
			const dl = data.downloadUrl || data.download_url;
			if (dl && downloadBtn) {
				downloadBtn.href = '#';
				downloadBtn.onclick = (ev) => { ev.preventDefault(); downloadRecording(data.id || data.jobId, data.recording_name || data.recordingName); };
				downloadBtn.style.display = ""; // remove inline none
				downloadBtn.classList.remove("hidden");
			}
			break;
		case 'error':
			if (iconEl) iconEl.innerHTML = SVGS.error;
			if (labelEl) { labelEl.textContent = "Error"; labelEl.className = "font-medium text-red-700"; }
			if (errorText) { errorText.textContent = data.errorMessage || data.error || "An unknown error occurred."; errorText.classList.remove("hidden"); }
			break;
		default:
			if (iconEl) iconEl.innerHTML = SVGS.unknown;
			if (labelEl) labelEl.textContent = status;
	}

	updateCountdownUI();
}

// ==========================================
// Multiple Active Status Cards
// ==========================================
function renderActiveStatusCards(recordings) {
	const container = document.getElementById('status-cards');
	const template = document.getElementById('status-card-template');
	if (!container || !template) return;
	const activeStatuses = ['pending','recording','uploading','clipping','rendering'];
	const activeRecs = recordings.filter(r => activeStatuses.includes(((r.status||'')+"").toLowerCase()));

	container.innerHTML = '';
	activeRecordingsMap = {};

	if (!activeRecs || activeRecs.length === 0) {
		container.classList.add('hidden');
		if (activeCountdownInterval) { clearInterval(activeCountdownInterval); activeCountdownInterval = null; }
		return;
	}

	activeRecs.forEach(rec => {
		const node = template.content.cloneNode(true);
		const section = node.querySelector('section');
		const id = rec.id || rec.jobId;
		if (!id) return;
		section.setAttribute('data-job-id', id);
		section.setAttribute('data-start-time', rec.startTime || rec.start_time || rec.created_at || '');
		section.setAttribute('data-duration-minutes', (rec.durationMinutes || rec.duration_minutes || 0));

		// Find structural elements
		const nameEl = node.querySelector('.status-name');
		const iconEl = node.querySelector('.status-icon');
		const labelEl = node.querySelector('.status-label');
		
		// --------------------------------------------------------------------------------------
		// FIX: Completely REMOVE the download button from the DOM for active cards.
		// Because the index.html template uses Tailwind responsive classes (sm:inline-block),
		// simply adding `.hidden` fails on desktop. Removing it guarantees it cannot appear.
		// --------------------------------------------------------------------------------------
		const downloadElements = node.querySelectorAll('.btn-download, a, button');
		downloadElements.forEach(el => {
			const text = (el.textContent || '').toLowerCase();
			const cls = (el.className || '').toString().toLowerCase();
			if (text.includes('download') || cls.includes('download')) {
				el.remove(); 
			}
		});

		// --------------------------------------------------------------------------------------
		// FIX: Correctly control the Cancel Button's display without fighting Tailwind
		// --------------------------------------------------------------------------------------
		let cancelEl = node.querySelector('.btn-cancel');
		if (!cancelEl) {
			const allBtns = node.querySelectorAll('button, a');
			for (let i = 0; i < allBtns.length; i++) {
				if ((allBtns[i].textContent || '').toLowerCase().includes('cancel')) {
					cancelEl = allBtns[i]; break;
				}
			}
		}

		if (cancelEl) {
            // Strip Tailwind display classes that cause weird responsive behavior
            cancelEl.classList.remove('hidden', 'sm:inline-block', 'inline-block');
            cancelEl.style.display = 'none'; // hidden by default
			cancelEl.addEventListener('click', () => cancelRecordingFor(id));
		}

		const endEl = node.querySelector('.btn-end-now');
		if (endEl) {
			endEl.style.display = 'none'; // only a live recording can be ended
			endEl.addEventListener('click', () => endRecordingNow(id, endEl));
		}

		const errorEl = node.querySelector('.status-error-text');
		if (errorEl) errorEl.classList.add('hidden');

		const progressContainer = node.querySelector('.status-progress-container');
		if (progressContainer) progressContainer.classList.add('hidden');

		if (nameEl) {
			nameEl.textContent = rec.recordingName || rec.recording_name || '';
			if (rec.priority) nameEl.insertAdjacentHTML('beforeend', priorityBadgeHtml(rec));
			if (rec.weekly_schedule_id) nameEl.insertAdjacentHTML('beforeend', weeklyBadgeHtml(rec));
		}
		const status = ((rec.status||'')+"").toLowerCase();

		// Set visuals based on status
		if (status === 'pending') {
			if (iconEl) iconEl.innerHTML = SVGS.pending;
			if (labelEl) labelEl.textContent = 'Pending';
			if (cancelEl) cancelEl.style.display = 'inline-block'; // force show using inline CSS
		} else if (status === 'recording' && rec.end_requested) {
			// Ended with End Now: the captured footage is being assembled and saved
			if (iconEl) iconEl.innerHTML = SVGS.spinner('text-blue-500');
			if (labelEl) labelEl.textContent = 'Saving Recording';
		} else if (status === 'recording') {
			if (iconEl) iconEl.innerHTML = SVGS.recording;
			if (labelEl) { labelEl.textContent = 'Recording Live'; labelEl.classList.add('text-red-700'); }
			if (cancelEl) cancelEl.style.display = 'inline-block'; // force show using inline CSS
			if (endEl) endEl.style.display = 'inline-block';
			if (progressContainer) progressContainer.classList.remove('hidden');
		} else if (status === 'uploading') {
			if (iconEl) iconEl.innerHTML = SVGS.spinner('text-blue-500');
			if (labelEl) labelEl.textContent = 'Uploading to Storage';
			// cancelEl stays hidden
		} else if (status === 'clipping') {
			if (iconEl) iconEl.innerHTML = SVGS.spinner('text-purple-600');
			if (labelEl) { labelEl.textContent = 'Extracting Clip'; labelEl.classList.add('text-purple-700'); }
		} else if (status === 'rendering') {
			if (iconEl) iconEl.innerHTML = SVGS.spinner('text-yellow-600');
			if (labelEl) { labelEl.textContent = 'Rendering'; labelEl.classList.add('text-yellow-700'); }
		}

		// Collapse the action row (and its spacing) when the card has no buttons to show
		const actionsEl = node.querySelector('.status-card-actions');
		if (actionsEl && ![cancelEl, endEl].some(el => el && el.style.display !== 'none')) {
			actionsEl.style.display = 'none';
			const infoEl = node.querySelector('.status-card-info');
			if (infoEl) infoEl.classList.remove('mb-4');
		}

		container.appendChild(node);
		activeRecordingsMap[id] = rec;
	});

	container.classList.remove('hidden');

	if (activeCountdownInterval) clearInterval(activeCountdownInterval);
	activeCountdownInterval = setInterval(updateAllCountdowns, 1000);
	updateAllCountdowns();

	// While a recording is being saved, refresh until it lands in Past Recordings
	if (activeRefreshTimeout) clearTimeout(activeRefreshTimeout);
	activeRefreshTimeout = null;
	if (activeRecs.some(r => r.end_requested || ((r.status || '') + '').toLowerCase() === 'uploading')) {
		activeRefreshTimeout = setTimeout(loadRecordings, 10000);
	}
}

function updateAllCountdowns() {
	const now = Date.now();
	Object.keys(activeRecordingsMap).forEach(id => {
		const rec = activeRecordingsMap[id];
		const section = document.querySelector(`[data-job-id="${id}"]`);
		if (!section) return;
		const timerEl = section.querySelector('.status-timer');
		const progressBar = section.querySelector('.status-progress-bar');
		const progressContainer = section.querySelector('.status-progress-container');

		const startTime = new Date(rec.startTime || rec.start_time || rec.created_at).getTime();
		const durationMs = (rec.durationMinutes || rec.duration_minutes || 0) * 60 * 1000;
		const endTime = startTime + durationMs;
		const status = ((rec.status||'')+"").toLowerCase();

		if (status === 'pending') {
			const diff = startTime - now;
			timerEl.textContent = diff > 0 ? `• Starts in: ${formatTimeDiff(diff)}` : '• Starting momentarily...';
		} else if (status === 'recording' && rec.end_requested) {
			timerEl.textContent = '• Ended early';
			if (progressContainer) progressContainer.classList.add('hidden');
		} else if (status === 'recording') {
			const diff = endTime - now;
			if (diff > 0) {
				timerEl.textContent = `• Remaining: ${formatTimeDiff(diff)}`;
				if (progressBar && durationMs > 0) {
					const percent = Math.min(100, Math.max(0, ((now - startTime) / durationMs) * 100));
					progressBar.style.width = `${percent}%`;
					progressContainer.classList.remove('hidden');
				}
			} else {
				timerEl.textContent = '• Finishing up...';
				if (progressBar) progressBar.style.width = '100%';
			}
		} else {
			timerEl.textContent = '';
		}
	});
}

async function cancelRecordingFor(id) {
	if (!id) return;
	if (!confirm('Are you sure you want to cancel this recording?')) return;
	try {
		const res = await apiCall(`/cancel/${id}`, 'POST');
		if (!res.ok) {
			const err = await res.json();
			throw new Error(err.error || 'Failed to cancel recording');
		}
		// refresh
		loadRecordings();
	} catch (e) { alert('Error cancelling: ' + e.message); }
}

async function endRecordingNow(id, button) {
	if (!id) return;
	if (!confirm('End this recording now? Everything recorded so far will be saved.')) return;
	if (button) { button.disabled = true; button.textContent = 'Ending…'; }
	try {
		const res = await apiCall(`/end/${id}`, 'POST');
		if (!res.ok) {
			const err = await res.json().catch(() => ({}));
			throw new Error(err.error || 'Failed to end recording');
		}
		loadRecordings();
	} catch (e) {
		if (button) { button.disabled = false; button.textContent = 'End Now'; }
		alert('Error ending recording: ' + e.message);
	}
}

async function cancelRecording() {
	if (!currentJobId) return;
	if (!confirm("Are you sure you want to cancel this recording?")) return;

	try {
		const res = await apiCall(`/cancel/${currentJobId}`, "POST");
		if (!res.ok) {
			const err = await res.json();
			throw new Error(err.error || 'Failed to cancel recording');
		}

		stopPolling();
		const statusCard = document.getElementById("status-card"); if (statusCard) statusCard.classList.add("hidden");
		loadRecordings();
	} catch (e) {
		alert("Error cancelling: " + e.message);
	}
}

// ==========================================
// Recordings List
// ==========================================
function recordingExpiryText(expiresAt) {
	if (!expiresAt) return '';
	const expiryMs = new Date(expiresAt).getTime();
	if (!Number.isFinite(expiryMs)) return '';
	const remaining = expiryMs - Date.now();
	if (remaining <= 0) return 'deletion due';
	if (remaining >= 24 * 3600 * 1000) return `deletes in ${Math.floor(remaining / (24 * 3600 * 1000))}d`;
	if (remaining >= 3600 * 1000) return `deletes in ${Math.floor(remaining / (3600 * 1000))}h`;
	return 'deletes in <1hr';
}

async function loadRecordings() {
	try {
		const res = await apiCall("/recordings");
		if (!res.ok) throw new Error("Failed to fetch recordings");
		let recordings = await res.json();

		recordings.sort((a,b) => new Date(b.created_at || b.startTime || b.start_time) - new Date(a.created_at || a.startTime || a.start_time));

		// Render any active recordings in the status area, and show only past recordings below
		renderActiveStatusCards(recordings);

		const listEl = document.getElementById("recordings-list");
		if (!listEl) return;
		listEl.innerHTML = "";

		const activeStatuses = ['pending','recording','uploading','clipping','rendering'];
		const pastRecordings = recordings.filter(r => !activeStatuses.includes(((r.status||'')+"").toLowerCase()));

		if (!pastRecordings || pastRecordings.length === 0) {
			listEl.innerHTML = "<p class='text-gray-500 text-sm py-4 text-center'>No past recordings found.</p>";
			return;
		}

		pastRecordings.forEach(rec => {
			const div = document.createElement("div");
			div.className = "recording-row py-4 flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center";

			const status = (rec.status || '').toString().toLowerCase();
			const isDeleted = ['deleted','removed','canceled','cancelled'].includes(status) || rec.deleted === true || rec.isDeleted === true;
			const id = rec.id || rec.jobId;
			const recName = rec.recording_name || rec.recordingName || '';

			let actionButtonsHtml = "";
			const canDownload = status === 'done' && (rec.download_url || rec.downloadUrl);
			if (canDownload && !isDeleted) {
				actionButtonsHtml = `
					<a href="#" class="action-watch inline-flex items-center justify-center px-3 py-1.5 border border-blue-300 text-xs font-medium rounded shadow-sm text-blue-700 bg-white hover:bg-blue-50">Watch</a>
					<a href="#" aria-label="Share recording" class="action-share inline-flex items-center justify-center px-3 py-1.5 border border-gray-300 text-xs font-medium rounded shadow-sm text-gray-700 bg-white hover:bg-gray-50 focus:outline-none">
						<svg class="w-4 h-4" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg"><path fill-rule="evenodd" clip-rule="evenodd" d="M1 18.5088C1 13.1679 4.90169 8.77098 9.99995 7.84598V5.51119C9.99995 3.63887 12.1534 2.58563 13.6313 3.73514L21.9742 10.224C23.1323 11.1248 23.1324 12.8752 21.9742 13.7761L13.6314 20.2649C12.1534 21.4144 10 20.3612 10 18.4888V16.5189C7.74106 16.9525 5.9625 18.1157 4.92778 19.6838C4.33222 20.5863 3.30568 20.7735 2.55965 20.5635C1.80473 20.3511 1.00011 19.6306 1 18.5088ZM12.4034 5.31385C12.2392 5.18613 11.9999 5.30315 11.9999 5.51119V9.41672C11.9999 9.55479 11.8873 9.66637 11.7493 9.67008C8.09094 9.76836 4.97774 12.0115 3.66558 15.1656C3.46812 15.6402 3.31145 16.1354 3.19984 16.647C3.07554 17.217 3.00713 17.807 3.00053 18.412C3.00018 18.4442 3 18.4765 3 18.5088C3.00001 18.6437 3.18418 18.6948 3.25846 18.5822C3.27467 18.5577 3.29101 18.5333 3.30747 18.5088C3.63446 18.0244 4.01059 17.5765 4.42994 17.168C7.05882 15.1158 9.28642 14.3823 11.7496 14.3357C11.8877 14.3331 12 14.4453 12 14.5834V18.4888C12 18.6969 12.2393 18.8139 12.4035 18.6862L20.7463 12.1973C20.875 12.0973 20.875 11.9028 20.7463 11.8027L12.4034 5.31385Z" fill="currentColor"/></svg>
					</a>
					<a href="#" class="action-download inline-flex items-center justify-center px-3 py-1.5 border border-transparent text-xs font-medium rounded shadow-sm text-white bg-blue-600 hover:bg-blue-700">Download</a>
				`;
			}
			const cloud = cloudBackupInfo(rec);
			if (cloud.hasSeparateBackup) {
				actionButtonsHtml += `
					<a href="#" title="The cloud backup copy of this recording" class="action-backup action-download inline-flex items-center justify-center px-3 py-1.5 border border-amber-300 text-xs font-medium rounded shadow-sm text-amber-800 bg-white hover:bg-amber-50">Backup</a>
				`;
			}
			// Notes about the footage go away with the footage
			const warningHtml = rec.warning && !isDeleted ? `<p class="text-xs text-amber-700 mt-1">${escapeHtml(rec.warning)}</p>` : '';

			const createdAt = rec.created_at || rec.startTime || rec.start_time;
			const expiryText = isDeleted ? '' : recordingExpiryText(rec.expires_at);
			const autodeleteHtml = expiryText ? ` <span>&bull;</span> <span class="text-xs text-gray-500">${escapeHtml(expiryText)}</span>` : '';

			div.innerHTML = `
				<div class="recording-info flex-1 min-w-0 pr-0 sm:pr-4">
					<h4 class="text-sm font-medium text-gray-900 truncate">
						${escapeHtml(rec.recording_name || rec.recordingName || '')}
						${rec.job_type === 'clip' ? '<span class="ml-1.5 badge badge-clip">Buffer Clip</span>' : ''}
						${priorityBadgeHtml(rec)}${weeklyBadgeHtml(rec)}
					</h4>
					<div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
						<span>${createdAt ? new Date(createdAt).toLocaleString(undefined, {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'}) : ''}</span>
						<span>&bull;</span>
						<span>${rec.duration_minutes || rec.durationMinutes || '-'} min</span>
						<span>&bull;</span>
						<span class="badge badge-${(status||'')}">${escapeHtml(rec.status || '')}</span>
						${autodeleteHtml}
					</div>
					<p class="text-xs text-gray-500 mt-1">Views: ${escapeHtml(String(Number(rec.download_count || rec.downloadCount || 0) + Number(rec.watch_count || rec.watchCount || 0)))}</p>
					${warningHtml}${cloud.html}
				</div>
				<div class="recording-actions w-full sm:w-auto flex flex-row flex-wrap items-center gap-2 sm:flex-shrink-0">
					${actionButtonsHtml}
				</div>
			`;

			// Keep recording values in the listener closure, never in executable HTML.
			div.addEventListener('click', event => {
				const action = event.target.closest('a');
				if (!action || !div.contains(action)) return;
				event.preventDefault();
				if (action.classList.contains('action-watch')) watchRecording(id);
				else if (action.classList.contains('action-share')) copyShareLink(action, id);
				else if (action.classList.contains('action-backup')) downloadRecording(`${id}_backup`);
				else if (action.classList.contains('action-download')) downloadRecording(id, recName);
			});
			listEl.appendChild(div);
		});

	} catch (e) {
		console.error("Load recordings error:", e);
		const el = document.getElementById("recordings-list"); if (el) el.innerHTML = "<p class='text-red-500 text-sm py-4 text-center'>Failed to load recordings.</p>";
	}
}

// ==========================================
// Admin Functionality
// ==========================================
async function loadLogs() {
	if (currentRole !== 'admin') return;
	const filterVal = (document.getElementById("log-filter") || {}).value || 'all';
	const tbody = document.getElementById("log-table-body");
	if (!tbody) return;
	tbody.innerHTML = "<tr><td colspan='4' class='px-6 py-4 text-center text-sm text-gray-500'>Loading logs...</td></tr>";

	try {
		const res = await apiCall("/logs?limit=200");
		if (!res.ok) throw new Error("Failed to load logs");
		let logs = await res.json();

		updateAdminStats(logs);

		// Pre-filter logs based on select dropdown if it's not "all"
		if (filterVal !== 'all') {
			logs = logs.filter(l => {
				const eName = (l.event_type || l.event || '').toLowerCase();
				let lvl = (l.level || 'info').toLowerCase();
				// If level isn't explicitly set by backend, infer it to make filtering work
				if (!l.level) {
					if (eName.includes('error') || eName.includes('fail') || eName.includes('unauthorized')) lvl = 'error';
					else if (eName.includes('warn')) lvl = 'warning';
					else if (eName.includes('success') || eName.includes('done')) lvl = 'success';
					if (eName === 'priority_result') lvl = cloudVerdictNote((l.details || {}).verdict).level || lvl;
					if (eName === 'weekly_record_missed') lvl = 'warning';
				}
				return lvl === filterVal;
			});
		}

		tbody.innerHTML = '';
		if (!logs || logs.length === 0) {
			tbody.innerHTML = "<tr><td colspan='4' class='px-6 py-4 text-center text-sm text-gray-500'>No logs found.</td></tr>";
			return;
		}

		logs.forEach(log => {
			const tr = document.createElement('tr');
			
			// Use event_type first, fall back to event, then default to info
			const eventName = log.event_type || log.event || 'info';
			let level = (log.level || 'info').toLowerCase();
			
			// Try to automatically color-code the badge if a "level" isn't explicitly provided
			if (!log.level) {
				const eNameLower = eventName.toLowerCase();
				if (eNameLower.includes('buffer')) level = 'buffer';
				else if (eNameLower.includes('start')) level = 'start';
				else if (eNameLower.includes('error') || eNameLower.includes('fail') || eNameLower.includes('unauthorized')) level = 'error';
				else if (eNameLower.includes('warn')) level = 'warning';
				else if (eNameLower.includes('success') || eNameLower.includes('done')) level = 'success';
				if (eNameLower === 'priority_result') level = cloudVerdictNote((log.details || {}).verdict).level || level;
				if (eNameLower === 'weekly_record_missed') level = 'warning';
			}

			const badgeClass = getBadgeClassForLevel(level);
			let details = log.details || {};
			let detailsText = typeof details === 'string' ? details : JSON.stringify(details);
			
			// Friendly translations for specific events
			if (eventName === 'record_finish' && details.fileSize) detailsText = `Size: ${details.fileSize}`;
			if (eventName === 'login_fail') detailsText = `Wrong password attempt`;
			const friendly = friendlyLogText(eventName, details);
			if (friendly) detailsText = friendly;

			tr.innerHTML = `
				<td class="px-6 py-4 whitespace-nowrap text-xs text-gray-500">${new Date(log.timestamp).toLocaleString()}</td>
				<td class="px-6 py-4 whitespace-nowrap"><span class="badge ${badgeClass}">${escapeHtml(eventName)}</span></td>
				<td class="px-6 py-4 whitespace-nowrap text-sm text-gray-500">${escapeHtml(log.role || 'system')}</td>
				<td class="px-6 py-4 text-sm text-gray-500 truncate max-w-xs" title="${escapeHtml(detailsText)}">${escapeHtml(detailsText)}</td>
			`;
			tbody.appendChild(tr);
		});

	} catch (e) {
		tbody.innerHTML = `<tr><td colspan='4' class="px-6 py-4 text-center text-sm text-red-500">Failed to load logs: ${e.message}</td></tr>`;
	}
}

// Plain-English details for events whose notes no longer appear on the recordings page
function friendlyLogText(eventName, details) {
	if (!details || typeof details !== 'object') return '';
	const who = details.recording_name || details.job_id;
	const prefix = who ? `${who}: ` : '';
	switch (eventName) {
		case 'priority_result': {
			const text = cloudVerdictNote(details.verdict, details.reason).text;
			return text ? prefix + text : '';
		}
		case 'priority_schedule_failed': return `${prefix}Cloud backup couldn't be scheduled: ${details.error || ''}`;
		case 'priority_no_result': return `${prefix}Cloud backup never reported back - check the Cloud Run job's logs`;
		case 'priority_backup_promoted': return `${prefix}The Pi's recording failed, so the cloud backup is now the recording` + (details.pi_error ? ` (${details.pi_error})` : '');
		case 'record_end_now': return `${prefix}Ended early with End Now; everything recorded so far is being saved`;
		case 'record_scheduled': return details.weekly_schedule_id ? `${prefix}Scheduled automatically by a weekly schedule` : '';
		case 'weekly_record_linked': return `${prefix}Already scheduled as ${details.existing_name || 'another recording'}, so the weekly schedule didn't add a second one`;
		case 'weekly_record_failed': return `${prefix}The weekly schedule couldn't schedule this recording: ${details.error || ''}`;
		case 'weekly_record_missed': return `${prefix}Missed: the server was offline for the whole scheduled time`;
		case 'weekly_record_skipped': return `${prefix}Skipped, as set on its weekly schedule`;
		case 'schedule_skipped': {
			const n = Number(details.count) || 0;
			const until = details.skip_through ? ` (through ${new Date(details.skip_through).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })})` : '';
			return `Weekly schedule ${details.name_prefix || ''}: skipping the next ${n === 1 ? 'run' : n + ' runs'}${until}`;
		}
		case 'schedule_skip_cleared': return `Weekly schedule ${details.name_prefix || ''}: skipping undone`;
		case 'schedule_created':
		case 'schedule_updated':
		case 'schedule_deleted': {
			const verb = { schedule_created: 'added', schedule_updated: 'updated', schedule_deleted: 'deleted' }[eventName];
			const paused = eventName !== 'schedule_deleted' && details.enabled === false ? ' (paused)' : '';
			return `Weekly schedule ${verb}: ${details.name_prefix || ''}, ${details.weekday || ''}s at ${details.time ? formatClockTime(details.time) : ''}${paused}`;
		}
		default: return '';
	}
}

function formatStorageSize(bytes) {
	const size = Number(bytes) || 0;
	if (size >= 1073741824) return `${(size / 1073741824).toFixed(1)} GB`;
	if (size >= 1048576) return `${(size / 1048576).toFixed(1)} MB`;
	if (size >= 1024) return `${Math.round(size / 1024)} KB`;
	return `${Math.round(size)} B`;
}

function estimateRecordingSizeMb(minutes) {
	const mins = Number(minutes) || 0;
	return Math.max(0, mins * 12.02);
}

function estimateRecordingSizeGb(minutes) {
	return estimateRecordingSizeMb(minutes) / 1024;
}

async function fetchR2Usage() {
	const res = await apiCall('/r2/gb');
	if (!res.ok) {
		throw new Error('Failed to fetch R2 inventory');
	}
	return await res.json();
}

async function checkR2CapacityForNewRecording(minutes) {
	const usage = await fetchR2Usage();
	const usageRes = await apiCall('/recordings');
	if (!usageRes.ok) throw new Error('Failed to fetch scheduled recordings');
	const recordings = await usageRes.json();

	const currentUsedGb = Number(usage.total_gb || usage.used_gb || 0) || 0;
	const limitGb = Number(usage.limit_gb || 10) || 10;
	const newRecordGb = estimateRecordingSizeGb(minutes);

	const scheduledEstimateGb = recordings.reduce((sum, rec) => {
		const status = (rec.status || '').toString().toLowerCase();
		if (['deleted', 'removed', 'canceled', 'cancelled'].includes(status)) return sum;
		if (!['pending', 'recording', 'uploading', 'clipping', 'rendering'].includes(status)) return sum;

		const durationMinutes = Number(rec.duration_minutes ?? rec.durationMinutes ?? 0) || 0;
		if (durationMinutes <= 0) return sum;
		return sum + estimateRecordingSizeGb(durationMinutes);
	}, 0);

	const projectedTotalGb = currentUsedGb + scheduledEstimateGb + newRecordGb;
	const remainingGb = Math.max(0, limitGb - projectedTotalGb);

	return {
		ok: projectedTotalGb <= limitGb,
		limitGb,
		currentUsedGb,
		scheduledEstimateGb,
		newRecordGb,
		projectedTotalGb,
		remainingGb,
		message: `Projected use: ${projectedTotalGb.toFixed(2)} GB / ${limitGb.toFixed(0)} GB (current ${currentUsedGb.toFixed(2)} GB + scheduled ${scheduledEstimateGb.toFixed(2)} GB + new ${newRecordGb.toFixed(2)} GB)`
	};
}

async function loadAdminRecordings() {
	if (currentRole !== 'admin') return;
	try {
		const [recordingsRes, r2UsageRes] = await Promise.all([
			apiCall('/recordings'),
			fetchR2Usage()
		]);

		if (!recordingsRes.ok) throw new Error('Failed to load recordings');
		let recordings = await recordingsRes.json();
		recordings.sort((a,b) => new Date(b.startTime || b.start_time) - new Date(a.startTime || a.start_time));

		const fileSizeMap = new Map();
		for (const file of (r2UsageRes.files || [])) {
			fileSizeMap.set(String(file.key), Number(file.size_bytes || 0));
		}

		const listEl = document.getElementById('admin-recordings-list');
		if (!listEl) return; listEl.innerHTML = '';

		if (!recordings || recordings.length === 0) {
			listEl.innerHTML = "<p class='text-gray-500 text-sm py-4 text-center'>No storage items found.</p>";
			return;
		}

		recordings.forEach(rec => {
			const status = (rec.status || '').toString().toLowerCase();
			const recordId = String(rec.id || rec.jobId || '');
			const exactSizeBytes = recordId ? (fileSizeMap.get(String(rec.r2_key || recordId)) ?? 0) : 0;
			const fileSize = exactSizeBytes || Number(rec.file_size || rec.fileSize || 0) || 0;
			
			const isR2Deleted = status === 'deleted' || status === 'removed' || rec.deleted === true || rec.isDeleted === true;
			const canErase = isR2Deleted || ['canceled', 'cancelled'].includes(status);
			const hideDeleteBtn = canErase || ['uploading', 'clipping', 'rendering'].includes(status);
			const canWatch = status === 'done' && !hideDeleteBtn;

			const div = document.createElement('div');
			div.className = 'admin-recording-row py-3 flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center';
			const watchBtnHtml = canWatch ? `<a href="#" class="action-watch admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-blue-300 shadow-sm text-xs font-medium rounded text-blue-700 bg-white hover:bg-blue-50">Watch</a>` : '';
			const deleteBtnHtml = hideDeleteBtn ? '' : `<button class="action-delete admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-red-300 shadow-sm text-xs font-medium rounded text-red-700 bg-white hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500">Delete</button>`;
			const eraseBtnHtml = canErase ? `<button class="action-erase admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-gray-300 shadow-sm text-xs font-medium rounded text-gray-500 bg-white hover:bg-gray-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-gray-400">Erase</button>` : '';
			const recordingName = rec.recordingName || rec.recording_name || '';
			const displayName = fileSize > 0 ? `${recordingName} · ${formatStorageSize(fileSize)}` : recordingName;
			div.innerHTML = `
				<div class="admin-recording-info flex-1 min-w-0 pr-0 sm:pr-4">
					<p class="text-sm font-medium text-gray-900 truncate">
						${escapeHtml(displayName)}
						${rec.job_type === 'clip' ? '<span class="ml-1.5 badge badge-clip">Buffer Clip</span>' : ''}
						${priorityBadgeHtml(rec)}${weeklyBadgeHtml(rec)}
					</p>
					<p class="text-xs text-gray-500 mt-1">ID: ${escapeHtml(recordId)} &bull; ${escapeHtml(rec.status || '')}</p>
					<p class="text-xs text-gray-500 mt-1">Views: ${escapeHtml(String(Number(rec.download_count || rec.downloadCount || 0) + Number(rec.watch_count || rec.watchCount || 0)))}</p>
					${cloudBackupInfo(rec).html}
				</div>
				<div class="recording-actions admin-actions w-full sm:w-auto flex flex-row flex-wrap items-center gap-2 sm:flex-shrink-0">
					${watchBtnHtml}${deleteBtnHtml}${eraseBtnHtml}
				</div>
			`;

			div.addEventListener('click', event => {
				const action = event.target.closest('a, button');
				if (!action || !div.contains(action)) return;
				event.preventDefault();
				if (action.classList.contains('action-watch')) watchRecording(recordId);
				else if (action.classList.contains('action-delete')) window.deleteRecording(recordId);
				else if (action.classList.contains('action-erase')) window.eraseRecord(recordId);
			});
			listEl.appendChild(div);
		});

	} catch (e) {
		const el = document.getElementById('admin-recordings-list'); if (el) el.innerHTML = "<p class='text-red-500 text-sm py-4 text-center'>Error loading storage management.</p>";
	}
}

async function updateAdminStats(logs) {
	try {
		const [recordingsRes, r2Usage] = await Promise.all([
			apiCall('/recordings'),
			fetchR2Usage()
		]);
		if (!recordingsRes.ok) throw new Error('Failed to fetch recordings');
	
		const recordings = await recordingsRes.json();
		const total = recordings.length || 0;
			const currentMonth = new Date().getMonth();
		const currentYear = new Date().getFullYear();
		const thisMonth = recordings.filter(r => { const d = new Date(r.startTime || r.start_time || r.created_at); return d.getMonth() === currentMonth && d.getFullYear() === currentYear; }).length;
		const active = recordings.filter(r => ['recording','pending','uploading'].includes(((r.status||'')+"").toLowerCase())).length;
		const storageBytes = Number(r2Usage.total_bytes || 0) || 0;
		const elTotal = document.getElementById('stat-total'); if (elTotal) elTotal.textContent = total;
		const elStorage = document.getElementById('stat-storage'); if (elStorage) elStorage.textContent = formatStorageSize(storageBytes);
		const elMonth = document.getElementById('stat-month'); if (elMonth) elMonth.textContent = thisMonth;
		const elActive = document.getElementById('stat-active'); if (elActive) elActive.textContent = active > 0 ? active + ' Job(s)' : 'None';
	} catch (e) {
		console.error('Stats error', e);
	}
}

window.deleteRecording = async function(id) {
	if (!confirm("This will permanently delete the file from storage. Are you sure?")) return;
	try {
		const res = await apiCall(`/recordings/${id}`, 'DELETE');
		if (!res.ok) throw new Error('Delete failed');
		loadAdminRecordings(); loadRecordings();
	} catch (e) { alert('Error deleting recording: ' + e.message); }
};

window.eraseRecord = async function(id) {
    if (!confirm("This will permanently erase this recording entry and delete any remaining files from storage. Continue?")) return;
    try {
        const res = await apiCall(`/recordings/${id}`, 'DELETE');
        if (!res.ok) {
            const error = await res.json();
            throw new Error(error.error || 'Erase failed');
        }
        loadAdminRecordings();
               loadRecordings();
    } catch (e) { alert('Error erasing record: ' + e.message); }
};

// ==========================================
// Scheduled Recordings (weekly, admin only)
// ==========================================
const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
let weeklySchedules = [];
let weeklyPriorityEnabled = false;
let editingSchedule = null;

function browserTimeZone() {
	try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; }
}

// "10:00" -> "10:00 AM" in the viewer's locale
function formatClockTime(hhmm) {
	const [h, m] = String(hhmm || '').split(':').map(Number);
	if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm || '';
	return new Date(2000, 0, 1, h, m).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

function formatScheduleWhen(iso) {
	const d = new Date(iso);
	if (!Number.isFinite(d.getTime())) return '';
	return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

// Next date this weekday/time comes around (today counts if the time hasn't passed yet)
function nextWeeklyDate(weekday, hhmm) {
	const now = new Date(Date.now());
	const [h, m] = String(hhmm || '').split(':').map(Number);
	const d = new Date(now);
	d.setHours(Number.isFinite(h) ? h : 0, Number.isFinite(m) ? m : 0, 0, 0);
	d.setDate(d.getDate() + ((weekday - d.getDay() + 7) % 7));
	if (d <= now) d.setDate(d.getDate() + 7);
	return d;
}

function initWeeklySchedules() {
	const newBtn = document.getElementById('btn-new-schedule');
	if (newBtn) newBtn.addEventListener('click', () => openScheduleForm(null));
	const form = document.getElementById('weekly-schedule-form');
	if (form) form.addEventListener('submit', handleWeeklyScheduleSubmit);
	const cancelBtn = document.getElementById('weekly-schedule-cancel');
	if (cancelBtn) cancelBtn.addEventListener('click', closeScheduleForm);
	attachRecordingNameRules(document.getElementById('weekly-name-prefix'), updateWeeklyNamePreview);
	['weekly-day', 'weekly-time'].forEach(id => {
		const el = document.getElementById(id);
		if (el) { el.addEventListener('input', updateWeeklyNamePreview); el.addEventListener('change', updateWeeklyNamePreview); }
	});
	const duration = document.getElementById('weekly-duration');
	if (duration) duration.addEventListener('input', updateWeeklyDurationHelper);
	const list = document.getElementById('weekly-schedules-list');
	if (list) {
		list.addEventListener('click', handleScheduleListClick);
		list.addEventListener('change', handleScheduleSkipChange);
	}
}

function updateWeeklyNamePreview() {
	const preview = document.getElementById('weekly-name-preview');
	if (!preview) return;
	const prefix = cleanRecordingName((document.getElementById('weekly-name-prefix') || {}).value);
	const weekday = parseInt((document.getElementById('weekly-day') || {}).value, 10) || 0;
	const time = (document.getElementById('weekly-time') || {}).value || '';
	const date = formatShortDate(nextWeeklyDate(weekday, time));
	preview.textContent = prefix
		? `Recordings will be named like ${prefix}_${date}`
		: `The date is added after the phrase, e.g. 10AM_${date}`;
}

function updateWeeklyDurationHelper() {
	const helper = document.getElementById('weekly-duration-helper');
	if (!helper) return;
	const mins = parseInt((document.getElementById('weekly-duration') || {}).value, 10);
	helper.textContent = isNaN(mins) || mins <= 0 ? '' : `(~ ${formatDurationText(mins)})`;
}

function showWeeklyScheduleError(msg) {
	const el = document.getElementById('weekly-schedule-error');
	if (!el) return;
	el.textContent = msg;
	el.classList.toggle('hidden', !msg);
}

function openScheduleForm(schedule) {
	editingSchedule = schedule;
	const form = document.getElementById('weekly-schedule-form');
	if (!form) return;
	document.getElementById('weekly-name-prefix').value = schedule ? schedule.name_prefix : '';
	document.getElementById('weekly-day').value = String(schedule ? schedule.weekday : 0);
	document.getElementById('weekly-time').value = schedule ? schedule.time : '10:00';
	document.getElementById('weekly-duration').value = schedule ? String(schedule.duration_minutes) : '';
	document.getElementById('weekly-priority').checked = !!(schedule && schedule.priority);
	document.getElementById('weekly-schedule-submit').textContent = schedule ? 'Save Changes' : 'Add Schedule';
	const priorityRow = document.getElementById('weekly-priority-row');
	if (priorityRow) priorityRow.classList.toggle('hidden', !weeklyPriorityEnabled);
	showWeeklyScheduleError('');
	updateWeeklyNamePreview();
	updateWeeklyDurationHelper();
	form.classList.remove('hidden');
	const newBtn = document.getElementById('btn-new-schedule');
	if (newBtn) newBtn.classList.add('hidden');
	document.getElementById('weekly-name-prefix').focus();
}

function closeScheduleForm() {
	editingSchedule = null;
	const form = document.getElementById('weekly-schedule-form');
	if (form) { form.reset(); form.classList.add('hidden'); }
	showWeeklyScheduleError('');
	const newBtn = document.getElementById('btn-new-schedule');
	if (newBtn) newBtn.classList.remove('hidden');
}

async function loadSchedules() {
	if (currentRole !== 'admin') return;
	const listEl = document.getElementById('weekly-schedules-list');
	if (!listEl) return;
	try {
		const res = await apiCall('/schedules');
		if (!res.ok) throw new Error('Failed to load schedules');
		const data = await res.json();
		weeklySchedules = Array.isArray(data.schedules) ? data.schedules : [];
		weeklyPriorityEnabled = !!data.priority_enabled;
		renderSchedules();
	} catch (e) {
		listEl.innerHTML = `<p class="text-red-500 text-sm py-4 text-center">Failed to load scheduled recordings: ${escapeHtml(e.message || String(e))}</p>`;
	}
}

function renderSchedules() {
	const listEl = document.getElementById('weekly-schedules-list');
	if (!listEl) return;
	listEl.innerHTML = '';
	if (!weeklySchedules.length) {
		listEl.innerHTML = "<p class='text-gray-500 text-sm py-4 text-center'>No scheduled recordings yet.</p>";
		return;
	}
	const localZone = browserTimeZone();
	weeklySchedules.forEach(s => {
		const zoneNote = s.timezone && localZone && s.timezone !== localZone ? ` (${s.timezone})` : '';
		const job = s.active_job;
		let status;
		if (!s.enabled) {
			status = `<span>Paused &bull; nothing is scheduled until it's resumed</span>`;
		} else if (job && job.status === 'recording') {
			status = `<span class="badge badge-recording">recording</span><span>${escapeHtml(job.recording_name || '')}</span>`;
		} else if (job && job.status === 'uploading') {
			status = `<span class="badge badge-uploading">uploading</span><span>${escapeHtml(job.recording_name || '')}</span>`;
		} else if (job) {
			status = `<span class="badge badge-info">Scheduled</span><span>${escapeHtml(job.recording_name || '')} &bull; ${escapeHtml(formatScheduleWhen(job.start_time))}</span>`;
		} else {
			status = `<span>Next: ${escapeHtml(s.next_name || '')} &bull; ${escapeHtml(formatScheduleWhen(s.next_start))}</span>`;
		}
		const runs = Array.isArray(s.upcoming_runs) ? s.upcoming_runs : [];
		const skipped = s.enabled ? runs.filter(r => r.skipped) : [];
		const skipLine = skipped.length ? `
				<div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
					<span class="badge badge-warning">Skipping</span><span>${escapeHtml(describeSkippedRuns(skipped))}</span>
					<button type="button" class="action-unskip text-xs font-medium text-blue-600 hover:text-blue-800 hover:underline">Undo</button>
				</div>` : '';
		const skipOptions = [1, 2, 3, 4, 5, 6, 8, 12].filter(n => n <= runs.length).map(n => {
			const label = n === 1 ? `Next run (${shortRunDate(runs[0])})` : `Next ${n} runs (to ${shortRunDate(runs[n - 1])})`;
			return `<option value="${n}">${escapeHtml(label)}</option>`;
		}).join('');
		// upcoming_runs comes from the skip-aware server; an older server leaves Skip unavailable
		const skipTitle = !s.enabled ? 'Resume the schedule to skip runs'
			: !runs.length ? "Skipping isn't available until the RecordSB server is updated"
			: 'Skip upcoming runs';
		const skipDisabled = !s.enabled || !runs.length;
		let note = '';
		if (s.enabled && s.last_result === 'error' && s.last_error) {
			note = `<p class="text-xs text-red-600 mt-1">Couldn't schedule ${escapeHtml(s.error_name || s.next_name || 'the next recording')}: ${escapeHtml(s.last_error)} Retrying automatically.</p>`;
		} else if (s.last_result === 'missed' && s.last_occurrence && Date.now() - new Date(s.last_occurrence).getTime() < 7 * 24 * 3600 * 1000) {
			note = `<p class="text-xs text-amber-700 mt-1">Missed ${escapeHtml(formatScheduleWhen(s.last_occurrence))}: the server was offline the whole time.</p>`;
		}

		const div = document.createElement('div');
		div.className = 'weekly-schedule-row py-3 flex flex-col gap-3 sm:flex-row sm:justify-between sm:items-center';
		div.dataset.scheduleId = s.id;
		div.innerHTML = `
			<div class="flex-1 min-w-0 pr-0 sm:pr-4">
				<p class="text-sm font-medium text-gray-900 truncate">
					Every ${escapeHtml(WEEKDAY_NAMES[s.weekday] || '')} at ${escapeHtml(formatClockTime(s.time))}${escapeHtml(zoneNote)}
					${priorityBadgeHtml(s)}
					${s.enabled ? '' : '<span class="ml-1.5 badge badge-pending">Paused</span>'}
				</p>
				<div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">
					<span>${escapeHtml(s.name_prefix)}_<span class="text-gray-400">date</span></span>
					<span>&bull;</span>
					<span>${escapeHtml(String(s.duration_minutes))} min</span>
				</div>
				<div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-gray-500">${status}</div>
				${skipLine}
				${note}
			</div>
			<div class="recording-actions admin-actions w-full sm:w-auto flex flex-row flex-wrap items-center gap-2 sm:flex-shrink-0">
				<button type="button" class="action-edit admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-gray-300 shadow-sm text-xs font-medium rounded text-gray-700 bg-white hover:bg-gray-50">Edit</button>
				<select aria-label="Skip upcoming runs" title="${escapeHtml(skipTitle)}" ${skipDisabled ? 'disabled' : ''} class="action-skip admin-action-btn pl-2.5 pr-7 py-1.5 border border-gray-300 shadow-sm text-xs font-medium rounded text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50 disabled:cursor-not-allowed">
					<option value="" selected disabled>Skip…</option>
					${skipOptions}
				</select>
				<button type="button" class="action-toggle admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-gray-300 shadow-sm text-xs font-medium rounded text-gray-700 bg-white hover:bg-gray-50">${s.enabled ? 'Pause' : 'Resume'}</button>
				<button type="button" class="action-delete admin-action-btn inline-flex items-center justify-center px-2.5 py-1.5 border border-red-300 shadow-sm text-xs font-medium rounded text-red-700 bg-white hover:bg-red-50 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-red-500">Delete</button>
			</div>
		`;
		listEl.appendChild(div);
	});
}

function handleScheduleListClick(event) {
	const button = event.target.closest('button');
	const row = event.target.closest('.weekly-schedule-row');
	if (!button || !row) return;
	const schedule = weeklySchedules.find(s => s.id === row.dataset.scheduleId);
	if (!schedule) return;
	if (button.classList.contains('action-unskip')) skipScheduleRuns(schedule, 0, button);
	else if (button.classList.contains('action-edit')) openScheduleForm(schedule);
	else if (button.classList.contains('action-toggle')) toggleSchedule(schedule, button);
	else if (button.classList.contains('action-delete')) deleteSchedule(schedule, button);
}

// A recording this schedule already put on the Recordings tab that hasn't started yet.
// One scheduled by hand that the schedule only linked to (own: false) is never cancelled by it.
function upcomingScheduledJob(schedule) {
	const job = schedule && schedule.active_job;
	return job && job.status === 'pending' && job.own ? job : null;
}

function shortRunDate(run) {
	const d = new Date(run && run.start);
	return Number.isFinite(d.getTime()) ? d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : '';
}

function describeSkippedRuns(runs) {
	if (runs.length === 1) return `${runs[0].name} (${shortRunDate(runs[0])})`;
	if (runs.length <= 3) return runs.map(shortRunDate).join(', ');
	return `${shortRunDate(runs[0])} to ${shortRunDate(runs[runs.length - 1])} (${runs.length} runs)`;
}

function handleScheduleSkipChange(event) {
	const select = event.target.closest('select.action-skip');
	const row = event.target.closest('.weekly-schedule-row');
	if (!select || !row) return;
	const count = parseInt(select.value, 10);
	select.value = '';
	const schedule = weeklySchedules.find(s => s.id === row.dataset.scheduleId);
	if (!schedule || !(count > 0)) return;
	const runs = schedule.upcoming_runs || [];
	const chosen = runs.slice(0, count);
	let message = count === 1
		? `Skip ${chosen[0].name} on ${formatScheduleWhen(chosen[0].start)}?`
		: `Skip the next ${count} runs, ${chosen[0].name} through ${chosen[count - 1].name}?`;
	const queued = upcomingScheduledJob(schedule);
	if (queued && chosen[0].queued) message += `\n\n${queued.recording_name} is already on the Recordings tab and will be cancelled.`;
	const resumed = runs.slice(count).filter(r => r.skipped).length;
	if (resumed) message += `\n\n${resumed} later run${resumed === 1 ? '' : 's'} that ${resumed === 1 ? 'was' : 'were'} being skipped will record again.`;
	if (!confirm(message)) return;
	skipScheduleRuns(schedule, count, select);
}

async function skipScheduleRuns(schedule, count, control) {
	if (control) control.disabled = true;
	try {
		const res = await apiCall(`/schedules/${encodeURIComponent(schedule.id)}/skip`, 'POST', { count });
		if (!res.ok) throw new Error('Only admins can change scheduled recordings.');
		await loadSchedules();
		loadRecordings();
	} catch (e) {
		alert(`Couldn't ${count ? 'skip' : 'undo skipping'}: ${e.message}`);
		if (control) control.disabled = false;
	}
}

function scheduleTitle(schedule) {
	return `${WEEKDAY_NAMES[schedule.weekday] || ''} ${formatClockTime(schedule.time)} (${schedule.name_prefix})`;
}

async function handleWeeklyScheduleSubmit(e) {
	e.preventDefault();
	showWeeklyScheduleError('');
	const prefix = cleanRecordingName(document.getElementById('weekly-name-prefix').value);
	const weekday = parseInt(document.getElementById('weekly-day').value, 10);
	const time = (document.getElementById('weekly-time').value || '').slice(0, 5);
	const duration = parseInt(document.getElementById('weekly-duration').value, 10);
	if (!prefix) return showWeeklyScheduleError('Enter a name phrase, e.g. 10AM.');
	if (!/^\d{2}:\d{2}$/.test(time)) return showWeeklyScheduleError('Please choose a start time.');
	if (isNaN(duration) || duration <= 0 || duration > 1440) return showWeeklyScheduleError('Please enter a duration between 1 and 1440 minutes.');

	const payload = { name_prefix: prefix, weekday, time, duration_minutes: duration };
	if (weeklyPriorityEnabled) payload.priority = document.getElementById('weekly-priority').checked;
	const editing = editingSchedule;
	if (!editing) payload.timezone = browserTimeZone() || undefined;

	// The schedule may already have put this week's recording on the Recordings tab
	const upcoming = upcomingScheduledJob(editing);
	if (upcoming) {
		const changed = ['name_prefix', 'weekday', 'time', 'duration_minutes'].some(k => payload[k] !== editing[k])
			|| ('priority' in payload && payload.priority !== !!editing.priority);
		if (changed) {
			payload.replace_upcoming = confirm(
				`${upcoming.recording_name} is already scheduled from this schedule.\n\n` +
				`OK: replace it with the new settings.\nCancel: keep it as it is; the changes start the week after.`);
		}
	}

	const submitBtn = document.getElementById('weekly-schedule-submit');
	if (submitBtn) submitBtn.disabled = true;
	try {
		const res = await apiCall(editing ? `/schedules/${encodeURIComponent(editing.id)}` : '/schedules', 'POST', payload);
		if (!res.ok) throw new Error('Only admins can change scheduled recordings.');
		closeScheduleForm();
		await loadSchedules();
		loadRecordings();
	} catch (err) {
		showWeeklyScheduleError(err.message || String(err));
	} finally {
		if (submitBtn) submitBtn.disabled = false;
	}
}

async function toggleSchedule(schedule, button) {
	const pausing = schedule.enabled;
	const upcoming = pausing ? upcomingScheduledJob(schedule) : null;
	if (pausing) {
		const extra = upcoming ? `\n\n${upcoming.recording_name} is already scheduled from it and will be cancelled too.` : '';
		if (!confirm(`Pause the ${scheduleTitle(schedule)} schedule?${extra}`)) return;
	}
	if (button) button.disabled = true;
	try {
		const body = { enabled: !pausing };
		if (upcoming) body.replace_upcoming = true;
		const res = await apiCall(`/schedules/${encodeURIComponent(schedule.id)}`, 'POST', body);
		if (!res.ok) throw new Error('Only admins can change scheduled recordings.');
		await loadSchedules();
		loadRecordings();
	} catch (e) {
		alert(`Couldn't ${pausing ? 'pause' : 'resume'} the schedule: ${e.message}`);
		if (button) button.disabled = false;
	}
}

async function deleteSchedule(schedule, button) {
	const upcoming = upcomingScheduledJob(schedule);
	const extra = upcoming ? `\n\n${upcoming.recording_name} is already scheduled from it and will be cancelled too.` : '';
	if (!confirm(`Delete the ${scheduleTitle(schedule)} schedule? Past recordings are kept.${extra}`)) return;
	if (button) button.disabled = true;
	try {
		const res = await apiCall(`/schedules/${encodeURIComponent(schedule.id)}${upcoming ? '?cancel_upcoming=1' : ''}`, 'DELETE');
		if (!res.ok) throw new Error('Only admins can change scheduled recordings.');
		if (editingSchedule && editingSchedule.id === schedule.id) closeScheduleForm();
		await loadSchedules();
		loadRecordings();
	} catch (e) {
		alert(`Couldn't delete the schedule: ${e.message}`);
		if (button) button.disabled = false;
	}
}

// ==========================================
// Utility Formatters
// ==========================================
function formatTimeDiff(ms) {
	const totalSecs = Math.floor(ms / 1000);
	const h = Math.floor(totalSecs / 3600);
	const m = Math.floor((totalSecs % 3600) / 60);
	const s = totalSecs % 60;
	return [h, m, s].map(v => v < 10 ? '0' + v : v).filter((v, i) => v !== '00' || i > 0).join(':');
}

function getBadgeClassForLevel(level) {
	switch(level) {
		case 'success': return 'badge-success';
		case 'error': return 'badge-danger';
		case 'warning': return 'badge-warning';
		case 'buffer': return 'badge-buffer';
		case 'start': return 'badge-start';
		default: return 'badge-info';
	}
}

function escapeHtml(unsafe) {
	if (unsafe === null || unsafe === undefined) return '';
	return unsafe.toString().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#039;');
}

window.downloadRecording = async function(id, suggestedName) {
    if (!id) return alert('Missing recording id');
    try {
        const res = await apiCall(`/download/${id}`);
        if (!res.ok) {
            let msg = 'Download failed';
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch(e) {}
            alert('Download failed: ' + msg);
            return;
        }
        const data = await res.json();
        if (!data.url) { alert('Failed to get download URL'); return; }

        // Navigate to the presigned URL — R2 returns Content-Disposition: attachment
        // so the browser downloads the file without leaving the page, on all devices
        window.location.href = data.url;
        loadRecordings();
        if (currentRole === 'admin') loadAdminRecordings();

    } catch (e) {
        console.error('Download error', e);
        alert('Download failed: ' + (e.message || e));
    }
};

window.copyShareLink = function(el, id) {
    const password = decodePassword(localStorage.getItem('recordsb_password'));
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
    // strings inside an external .js file. That's why this toast would
    // sometimes render with none of its styling applied and fall back to
    // a plain full-width block div. Inline styles apply synchronously and
    // never depend on that scan. This now matches clip.js: a small
    // tooltip centered under the button that triggered it, instead of a
    // corner toast, so behavior is consistent across pages.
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

window.watchRecording = async function(id) {
    if (!id) return alert('Missing recording id');
    try {
        const res = await apiCall(`/watch/${id}`);
        if (!res.ok) {
            let msg = 'Watch failed';
            try { const j = await res.json(); if (j && j.error) msg = j.error; } catch(e) {}
            alert('Watch failed: ' + msg);
            return;
        }
        const data = await res.json();
        if (!data.url) { alert('Failed to get watch URL'); return; }
        window.open(data.url, '_blank');
        loadRecordings();
        if (currentRole === 'admin') loadAdminRecordings();
    } catch (e) {
        console.error('Watch error', e);
        alert('Watch failed: ' + (e.message || e));
    }
};

// Buffer clip extraction handlers
async function handleClipSubmit() {
	const errorEl = document.getElementById('buffer-clip-error');
	if (errorEl) errorEl.classList.add('hidden');

	const recordingName = ((document.getElementById('clip-recording-name') || {}).value || '').trim();
	const { startMs, duration: durMins } = getClipSelection();

	if (!recordingName) return showClipError('Recording name cannot be empty.');
	if (!updateClipSelection()) return showClipError('Choose a valid clip start and duration within the available buffer.');

	const startMins = Math.max(1, Math.ceil((Date.now() - startMs) / 60000));
	const submitBtn = document.getElementById('clip-submit');
	if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Extracting...'; }

	try {
		const res = await apiCall('/buffer/clip', 'POST', {
			recording_name: recordingName,
			start_minutes_ago: startMins,
			duration_minutes: durMins
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) return showClipError(data.error || 'Failed to submit clip request.');

		['clip-recording-name', 'clip-start', 'clip-duration'].forEach(id => {
			const el = document.getElementById(id); if (el) el.value = '';
		});
		const helperEl = document.getElementById('clip-start-helper'); if (helperEl) helperEl.textContent = '';
		const gapEl = document.getElementById('buffer-gap-warning'); if (gapEl) gapEl.classList.add('hidden');

		const url = new URL(window.location.href);
		['start', 'duration', 'openBuffer', 'name'].forEach(key => url.searchParams.delete(key));
		history.replaceState(null, '', url.pathname + url.search + url.hash);

		loadRecordings();
		pollClipUntilDone(data.job_id);
	} catch (e) {
		showClipError(e.message || 'Request failed.');
	} finally {
		if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Extract Clip'; }
	}
}

function showClipError(msg) {
	const el = document.getElementById('buffer-clip-error');
	if (!el) return;
	el.textContent = msg;
	el.classList.remove('hidden');
}

async function pollClipUntilDone(jobId) {
	if (!jobId) return;
	if (clipPollingInterval) clearInterval(clipPollingInterval);
	let attempts = 0;
	clipPollingInterval = setInterval(async () => {
		attempts++;
		try {
			const res = await apiCall(`/status/${jobId}`);
			if (!res.ok) return;
			const data = await res.json();
			const status = String(data.status || '').toLowerCase();
			if (['done', 'error', 'cancelled', 'canceled'].includes(status)) {
				clearInterval(clipPollingInterval);
				clipPollingInterval = null;
				loadRecordings();
			}
		} catch (e) { /* keep polling */ }
		if (attempts >= 60 && clipPollingInterval) {
			clearInterval(clipPollingInterval);
			clipPollingInterval = null;
		}
	}, 5000);
}
