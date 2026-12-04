/*
 * Retro Bowl — Eye Aim (webcam gaze tracking)
 * ---------------------------------------------------------------------------
 * Replaces the keyboard mod. Your webcam tracks where you look (WebGazer.js)
 * and an on-screen crosshair follows your gaze. Click (or press SPACE) and the
 * ball is thrown to wherever you are looking — hold the button and look farther
 * away to throw with more power, exactly like dragging with the mouse.
 *
 *   Look around ......... aim the crosshair with your eyes
 *   Click / SPACE ....... press = start throw, look to aim, release = throw
 *   E ................... pause / resume eye tracking
 *   C ................... recalibrate (look at each dot, click it)
 *   H ................... show / hide this help bar
 */
(function () {
	'use strict';
	if (window.__rbEye) return;
	window.__rbEye = true;

	var WEBGAZER_SRC = 'https://cdn.jsdelivr.net/npm/webgazer@2.1.0/dist/webgazer.min.js';
	var SMOOTH = 0.30;        // fraction of the raw gaze error applied per frame
	var MIN_HOLD = 130;       // ms a synthesized press is held, minimum
	var CLICKS_PER_DOT = 3;

	var CURSOR = 'data:image/svg+xml;utf8,' + encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">' +
		'<circle cx="22" cy="22" r="13" fill="none" stroke="#e8fb52" stroke-width="2.5"/>' +
		'<circle cx="22" cy="22" r="16.5" fill="none" stroke="#e8fb52" stroke-opacity="0.35" stroke-width="1.5"/>' +
		'<line x1="22" y1="1" x2="22" y2="11" stroke="#e8fb52" stroke-width="2.5"/>' +
		'<line x1="22" y1="33" x2="22" y2="43" stroke="#e8fb52" stroke-width="2.5"/>' +
		'<line x1="1" y1="22" x2="11" y2="22" stroke="#e8fb52" stroke-width="2.5"/>' +
		'<line x1="33" y1="22" x2="43" y2="22" stroke="#e8fb52" stroke-width="2.5"/>' +
		'<circle cx="22" cy="22" r="2" fill="#e8fb52"/></svg>'
	);

	var canvas = null;
	var marker = null;
	var bar = null;
	var toggleBtn = null;
	var overlay = null;       // calibration / status overlay
	var overlayText = null;
	var dot = null;

	var gazeX = 0, gazeY = 0;     // smoothed gaze (client px)
	var rawX = 0, rawY = 0;       // latest raw prediction
	var haveGaze = false;
	var tracking = false;         // started (camera + calibration done)
	var paused = false;           // E toggles this
	var calibrating = false;
	var mouseDown = false;
	var downAt = 0;
	var pendingUp = false;
	var dispatching = false;
	var wgLoading = false;
	var calDots = [], calIndex = 0, calClicks = 0;

	function gameCanvas() {
		if (canvas && canvas.isConnected) return canvas;
		canvas = document.getElementById('canvas');
		return canvas;
	}

	function canvasRect() {
		var c = gameCanvas();
		return c ? c.getBoundingClientRect() : null;
	}

	function clampToCanvas() {
		var r = canvasRect();
		if (!r || !r.width || !r.height) return;
		gazeX = Math.min(Math.max(gazeX, r.left), r.right - 1);
		gazeY = Math.min(Math.max(gazeY, r.top), r.top + r.height - 1);
	}

	function moveMarker() {
		if (marker) {
			marker.style.transform = 'translate(' + (gazeX - 22) + 'px,' + (gazeY - 22) + 'px)' +
				(mouseDown ? ' scale(0.82)' : ' scale(1)');
		}
	}

	function sendMouseEvent(type, buttons) {
		var c = gameCanvas();
		if (!c) return;
		dispatching = true;
		try {
			c.dispatchEvent(new MouseEvent(type, {
				bubbles: true, cancelable: true, view: window,
				clientX: gazeX, clientY: gazeY, button: 0,
				buttons: buttons
			}));
		} finally { dispatching = false; }
	}

	function sendMove() {
		if (!tracking || paused || calibrating) return;
		if (!haveGaze) return;
		sendMouseEvent('mousemove', mouseDown ? 1 : 0);
		moveMarker();
	}

	function sendDown() {
		if (!tracking || paused || calibrating) return;
		clampToCanvas();
		mouseDown = true;
		pendingUp = false;
		downAt = performance.now();
		sendMouseEvent('mousedown', 1);
		moveMarker();
	}

	function sendUp() {
		if (!mouseDown) return;
		mouseDown = false;
		pendingUp = false;
		sendMouseEvent('mouseup', 0);
		moveMarker();
	}

	// --- calibration ---------------------------------------------------------

	var DOTS = [
		[0.12, 0.14], [0.5, 0.12], [0.88, 0.14],
		[0.12, 0.5], [0.5, 0.5], [0.88, 0.5],
		[0.12, 0.86], [0.5, 0.88], [0.88, 0.86]
	];

	function showDot(i) {
		var r = canvasRect();
		if (!r) return;
		var x = r.left + r.width * DOTS[i][0];
		var y = r.top + r.height * DOTS[i][1];
		dot.style.left = (x - 19) + 'px';
		dot.style.top = (y - 19) + 'px';
		calClicks = 0;
		overlayText.innerHTML = 'CALIBRATING ' + (i + 1) + '/9 &mdash; LOOK at the dot, then CLICK it (' +
			CLICKS_PER_DOT + ' clicks) <br><span style="opacity:.75">keep your head still</span>';
	}

	function startCalibration() {
		calibrating = true;
		calIndex = 0;
		overlay.style.display = 'flex';
		showDot(0);
	}

	function onCalClick(e) {
		e.preventDefault();
		e.stopPropagation();
		if (!window.webgazer) return;
		var r = canvasRect();
		if (!r) return;
		var tx = r.left + r.width * DOTS[calIndex][0];
		var ty = r.top + r.height * DOTS[calIndex][1];
		try { window.webgazer.recordScreenPosition(tx, ty, 'click'); } catch (err) {}
		calClicks++;
		if (calClicks >= CLICKS_PER_DOT) {
			calIndex++;
			if (calIndex >= DOTS.length) {
				calibrating = false;
				tracking = true;
				overlay.style.display = 'none';
				if (marker) marker.style.display = 'block';
				var c = gameCanvas();
				if (c) {
					var cr = c.getBoundingClientRect();
					gazeX = cr.left + cr.width / 2;
					gazeY = cr.top + cr.height / 2;
					moveMarker();
				}
				setToggleLabel();
			} else {
				showDot(calIndex);
			}
		}
	}

	// --- webgazer boot --------------------------------------------------------

	function loadWebgazer() {
		return new Promise(function (resolve, reject) {
			if (window.webgazer) return resolve();
			var s = document.createElement('script');
			s.src = WEBGAZER_SRC;
			s.onload = resolve;
			s.onerror = function () { reject(new Error('load')); };
			document.head.appendChild(s);
		});
	}

	function onGaze(data) {
		if (!data) return;
		rawX = data.x;
		rawY = data.y;
		haveGaze = true;
	}

	function startTracking() {
		if (wgLoading) return;
		wgLoading = true;
		overlay.style.display = 'flex';
		overlayText.textContent = 'STARTING CAMERA... allow webcam access when asked';
		dot.style.display = 'none';

		loadWebgazer().then(function () {
			var wg = window.webgazer;
			wg.setGazeListener(onGaze);
			return wg.begin();
		}).then(function () {
			var wg = window.webgazer;
			try { wg.showVideoPreview(false); } catch (e) {}
			try { wg.showPredictionPoints(false); } catch (e) {}
			try { wg.showFaceOverlay(false); } catch (e) {}
			try { wg.showFaceFeedbackBox(false); } catch (e) {}
			try { wg.removeMouseListeners(); } catch (e) {}
			wgLoading = false;
			dot.style.display = 'block';
			startCalibration();
		}).catch(function () {
			wgLoading = false;
			overlayText.innerHTML = 'COULD NOT START EYE TRACKING.<br>Camera access is required &mdash; allow the webcam and try again.';
		});
	}

	function setToggleLabel() {
		if (!toggleBtn) return;
		toggleBtn.textContent = !tracking ? 'EYE AIM: OFF'
			: paused ? 'EYE AIM: PAUSED' : 'EYE AIM: ON';
		toggleBtn.style.background = !tracking || paused ? '#5b3d10' : '#1a6d1a';
	}

	function toggleTracking() {
		if (!tracking) { startTracking(); return; }
		paused = !paused;
		if (paused) {
			sendUp();
			if (marker) marker.style.display = 'none';
		} else if (marker) {
			marker.style.display = 'block';
		}
		setToggleLabel();
	}

	function recalibrate() {
		if (!window.webgazer || wgLoading) return;
		sendUp();
		startCalibration();
	}

	// --- main loop -------------------------------------------------------------

	var lastT = 0;

	function step(now) {
		if (tracking && !paused && !calibrating && haveGaze) {
			var dx = rawX - gazeX;
			var dy = rawY - gazeY;
			if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
				gazeX += dx * SMOOTH;
				gazeY += dy * SMOOTH;
				clampToCanvas();
				sendMove();
			} else if (mouseDown) {
				sendMove(); // keep feeding position while holding still
			}
		}
		if (pendingUp && performance.now() - downAt >= MIN_HOLD) sendUp();
		requestAnimationFrame(step);
	}

	// --- input plumbing ----------------------------------------------------------

	// While eye aim is active, real mouse input on the canvas is re-targeted to
	// the gaze point: click starts/throws, real mouse position is ignored.
	function onRealMouseDown(e) {
		if (dispatching) return;
		if (e.target !== canvas) return;
		if (!tracking || paused || calibrating) return;
		e.preventDefault();
		e.stopPropagation();
		sendDown();
	}

	function onRealMouseUp(e) {
		if (dispatching) return;
		if (!tracking || paused || calibrating) return;
		var fromCanvas = (e.target === canvas) || mouseDown;
		if (!fromCanvas) return;
		e.preventDefault();
		if (e.target === canvas) e.stopPropagation();
		var wait = MIN_HOLD - (performance.now() - downAt);
		if (mouseDown && wait > 0) {
			pendingUp = true; // released too fast: hold briefly so the throw registers
		} else {
			sendUp();
		}
	}

	function onRealMouseMove(e) {
		if (dispatching) return;
		if (e.target !== canvas) return;
		if (!tracking || paused || calibrating) return;
		e.preventDefault();
		e.stopPropagation();
		sendMove();
	}

	var KEY_CODES = { 'Space': 'act', 'KeyE': 'toggle', 'KeyC': 'cal', 'KeyH': 'help' };

	function isTypingTarget(el) {
		if (!el || !el.tagName) return false;
		var tag = el.tagName.toUpperCase();
		if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
		if (el.isContentEditable) return true;
		if (tag !== 'INPUT') return false;
		var type = (el.type || 'text').toLowerCase();
		return type !== 'button' && type !== 'submit' && type !== 'checkbox' && type !== 'radio' && type !== 'range';
	}

	function onKeyDown(e) {
		if (isTypingTarget(e.target)) return;
		var name = KEY_CODES[e.code];
		if (!name) return;
		if (e.repeat) { e.preventDefault(); return; }
		if (name === 'act') { e.preventDefault(); sendDown(); return; }
		if (name === 'toggle') { e.preventDefault(); toggleTracking(); return; }
		if (name === 'cal') { e.preventDefault(); recalibrate(); return; }
		if (name === 'help') { e.preventDefault(); toggleBar(); return; }
	}

	function onKeyUp(e) {
		if (isTypingTarget(e.target)) return;
		if (KEY_CODES[e.code] === 'act') { e.preventDefault(); sendUp(); }
	}

	function onBlur() {
		sendUp();
	}

	function toggleBar() {
		if (bar) bar.style.display = (bar.style.display === 'none') ? '' : 'none';
	}

	// --- UI -------------------------------------------------------------------

	function buildUI() {
		marker = document.createElement('div');
		marker.id = 'rbe-cursor';
		marker.style.cssText =
			'position:fixed;left:0;top:0;width:44px;height:44px;' +
			'background-image:url("' + CURSOR + '");background-repeat:no-repeat;' +
			'pointer-events:none;z-index:2147483000;opacity:0.95;display:none;';
		document.body.appendChild(marker);

		bar = document.createElement('div');
		bar.id = 'rbe-bar';
		bar.style.cssText =
			'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);' +
			'font:12px/1.4 "Courier New",monospace;color:#e8fb52;' +
			'background:rgba(10,14,8,0.82);border:1px solid rgba(232,251,82,0.45);' +
			'border-radius:6px;padding:7px 14px;pointer-events:none;z-index:2147483000;' +
			'white-space:nowrap;letter-spacing:0.4px;text-shadow:0 1px 0 #000;';
		bar.innerHTML =
			'<b>EYE AIM</b>&nbsp; look = aim &middot; CLICK/SPACE hold = power, release = throw &middot; E pause &middot; C recalibrate &middot; H hide';
		document.body.appendChild(bar);

		toggleBtn = document.createElement('button');
		toggleBtn.id = 'rbe-toggle';
		toggleBtn.type = 'button';
		toggleBtn.style.cssText =
			'position:fixed;left:12px;bottom:12px;z-index:2147483000;' +
			'font:bold 12px "Courier New",monospace;color:#fff;letter-spacing:.5px;' +
			'background:#5b3d10;border:2px solid #fff;border-radius:6px;padding:10px 14px;cursor:pointer;' +
			'text-shadow:0 1px 0 #000;';
		toggleBtn.textContent = 'EYE AIM: OFF';
		toggleBtn.addEventListener('click', function (e) {
			e.stopPropagation();
			toggleTracking();
		});
		document.body.appendChild(toggleBtn);

		overlay = document.createElement('div');
		overlay.id = 'rbe-overlay';
		overlay.style.cssText =
			'position:fixed;inset:0;z-index:2147482900;display:none;background:rgba(0,0,0,0.55);';
		overlayText = document.createElement('div');
		overlayText.style.cssText =
			'position:absolute;left:50%;top:34px;transform:translateX(-50%);' +
			'font:bold 14px/1.6 "Courier New",monospace;color:#e8fb52;text-align:center;' +
			'background:rgba(10,14,8,0.9);border:1px solid rgba(232,251,82,0.45);' +
			'border-radius:8px;padding:10px 18px;pointer-events:none;white-space:nowrap;';
		overlayText.innerHTML = 'STARTING CAMERA...';
		overlay.appendChild(overlayText);

		dot = document.createElement('div');
		dot.style.cssText =
			'position:absolute;width:38px;height:38px;border-radius:50%;cursor:pointer;' +
			'background:radial-gradient(circle,#ffffff 0%,#e8fb52 55%,rgba(232,251,82,0.25) 75%,transparent 100%);' +
			'box-shadow:0 0 18px rgba(232,251,82,0.8);display:none;';
		dot.addEventListener('mousedown', function (e) {
			e.preventDefault();
			e.stopPropagation();
		});
		dot.addEventListener('click', onCalClick);
		overlay.appendChild(dot);
		document.body.appendChild(overlay);
	}

	function hideWebgazerUI() {
		var sels = ['.webgazerOverlay', '.webgazerVideoFeed', '.webgazerFaceFeedbackBox', '.webgazerFaceOverlay'];
		for (var i = 0; i < sels.length; i++) {
			try {
				var els = document.querySelectorAll(sels[i]);
				for (var j = 0; j < els.length; j++) els[j].style.display = 'none';
			} catch (e) {}
		}
	}

	function boot() {
		if (marker) return;
		buildUI();

		var c = gameCanvas();
		if (c) {
			var r = c.getBoundingClientRect();
			gazeX = r.left + r.width / 2;
			gazeY = r.top + r.height / 2;
		}

		window.addEventListener('mousedown', onRealMouseDown, true);
		window.addEventListener('mouseup', onRealMouseUp, true);
		window.addEventListener('mousemove', onRealMouseMove, true);
		window.addEventListener('keydown', onKeyDown, true);
		window.addEventListener('keyup', onKeyUp, true);
		window.addEventListener('blur', onBlur);

		setToggleLabel();
		setInterval(hideWebgazerUI, 1500);
		lastT = performance.now();
		requestAnimationFrame(step);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
