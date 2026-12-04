/*
 * Retro Bowl — Eye Aim (webcam gaze tracking)
 * ---------------------------------------------------------------------------
 * Your webcam tracks where you look (WebGazer.js) and an on-screen crosshair
 * follows your gaze. Click (or press SPACE) and the ball is thrown to wherever
 * you are looking — hold the button and look farther away to throw with more
 * power, exactly like dragging with the mouse.
 *
 *   Look around ......... aim the crosshair with your eyes
 *   Click / SPACE ....... press = start throw, look to aim, release = throw
 *   E ................... start / pause / resume eye tracking
 *   C ................... recalibrate
 *   V ................... show / hide webcam preview
 *   H ................... show / hide this help bar
 */
(function () {
	'use strict';
	if (window.__rbEye) return;
	window.__rbEye = true;

	var WEBGAZER_SRCS = [
		'https://cdn.jsdelivr.net/npm/webgazer@2.1.0/dist/webgazer.min.js',
		'https://unpkg.com/webgazer@2.1.0/dist/webgazer.min.js'
	];
	var SMOOTH = 0.25;        // fraction of raw gaze error applied per frame
	var DEADZONE = 2.5;       // px of raw movement ignored (jitter filter)
	var MIN_HOLD = 130;       // ms a synthesized press is held, minimum
	var CLICKS_PER_DOT = 3;
	var MOVE_EVERY = 150;     // ms between extra move samples per dot
	var STALE_MS = 1200;      // no prediction for this long = "no face"

	var CURSOR = 'data:image/svg+xml;utf8,' + encodeURIComponent(
		'<svg xmlns="http://www.w3.org/2000/svg" width="44" height="44" viewBox="0 0 44 44">' +
		'<circle cx="22" cy="22" r="13" fill="none" stroke="COL" stroke-width="2.5"/>' +
		'<circle cx="22" cy="22" r="16.5" fill="none" stroke="COL" stroke-opacity="0.35" stroke-width="1.5"/>' +
		'<line x1="22" y1="1" x2="22" y2="11" stroke="COL" stroke-width="2.5"/>' +
		'<line x1="22" y1="33" x2="22" y2="43" stroke="COL" stroke-width="2.5"/>' +
		'<line x1="1" y1="22" x2="11" y2="22" stroke="COL" stroke-width="2.5"/>' +
		'<line x1="33" y1="22" x2="43" y2="22" stroke="COL" stroke-width="2.5"/>' +
		'<circle cx="22" cy="22" r="2" fill="COL"/></svg>'
	);
	var CURSOR_ON = CURSOR.split('COL').join('#e8fb52');
	var CURSOR_STALE = CURSOR.split('COL').join('#ff5252');

	var canvas = null;
	var marker = null;
	var bar = null;
	var toggleBtn = null;
	var overlay = null;
	var overlayText = null;
	var dot = null;
	var checkActions = null;

	var gazeX = 0, gazeY = 0;      // smoothed gaze (client px)
	var rawX = 0, rawY = 0;        // latest raw prediction
	var offX = 0, offY = 0;        // calibration offset correction
	var haveGaze = false;
	var lastPredAt = 0;
	var staleUI = false;
	var phase = 'off';             // off | loading | finding | calibrating | checking | on
	var paused = false;
	var mouseDown = false;
	var downAt = 0;
	var pendingUp = false;
	var dispatching = false;
	var wgLoading = false;
	var moveTimer = null;
	var findTimer = null;
	var calX = 0, calY = 0;
	var calIndex = 0, calClicks = 0;
	var errSumX = 0, errSumY = 0, errSumN = 0;

	function wg() { return window.webgazer; }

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

	function setMarkerStyle(stale) {
		if (marker && staleUI !== stale) {
			staleUI = stale;
			marker.style.backgroundImage = 'url("' + (stale ? CURSOR_STALE : CURSOR_ON) + '")';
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
		if (phase !== 'on' || paused || !haveGaze) return;
		sendMouseEvent('mousemove', mouseDown ? 1 : 0);
		moveMarker();
	}

	function sendDown() {
		if (phase !== 'on' || paused) return;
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

	// --- gaze listener ----------------------------------------------------------

	function onGaze(data) {
		if (!data || typeof data.x !== 'number' || typeof data.y !== 'number') return;
		rawX = data.x + offX;
		rawY = data.y + offY;
		haveGaze = true;
		lastPredAt = performance.now();
	}

	// --- calibration ------------------------------------------------------------

	var DOTS = [
		[0.12, 0.14], [0.5, 0.12], [0.88, 0.14],
		[0.12, 0.5], [0.5, 0.5], [0.88, 0.5],
		[0.12, 0.86], [0.5, 0.88], [0.88, 0.86]
	];

	function dotPos(i) {
		var r = canvasRect();
		if (!r) return null;
		return [r.left + r.width * DOTS[i][0], r.top + r.height * DOTS[i][1]];
	}

	function showDot(i) {
		var p = dotPos(i);
		if (!p) return;
		calX = p[0]; calY = p[1];
		dot.style.left = (calX - 19) + 'px';
		dot.style.top = (calY - 19) + 'px';
		calClicks = 0;
		overlayText.innerHTML = 'CALIBRATING ' + (i + 1) + '/9 &mdash; LOOK at the dot, then CLICK it ' +
			CLICKS_PER_DOT + ' times<br><span style="opacity:.75">keep your head still and follow it with your eyes only</span>';
	}

	function startCalibration() {
		sendUp();
		phase = 'calibrating';
		paused = false;
		errSumX = 0; errSumY = 0; errSumN = 0; offX = 0; offY = 0;
		if (marker) marker.style.display = 'none';
		overlay.style.display = 'block';
		checkActions.style.display = 'none';
		showPreview(true);
		showDot(0);
		setToggleLabel();
		if (moveTimer) clearInterval(moveTimer);
		moveTimer = setInterval(function () {
			if (phase === 'calibrating' && wg()) {
				try { wg().recordScreenPosition(calX, calY, 'move'); } catch (e) {}
			}
		}, MOVE_EVERY);
	}

	function onCalClick(e) {
		e.preventDefault();
		e.stopPropagation();
		if (phase !== 'calibrating' || !wg()) return;
		try { wg().recordScreenPosition(calX, calY, 'click'); } catch (err) {}
		// collect the average prediction error at calibration targets, used
		// afterwards as a constant offset correction for this session
		if (haveGaze && performance.now() - lastPredAt < STALE_MS) {
			errSumX += calX - rawX;
			errSumY += calY - rawY;
			errSumN++;
		}
		calClicks++;
		if (calClicks >= CLICKS_PER_DOT) {
			calIndex++;
			if (calIndex >= DOTS.length) finishCalibration();
			else showDot(calIndex);
		}
	}

	function finishCalibration() {
		if (moveTimer) { clearInterval(moveTimer); moveTimer = null; }
		if (errSumN > 4) {
			offX = errSumX / errSumN;
			offY = errSumY / errSumN;
		}
		phase = 'checking';
		if (marker) marker.style.display = 'block';
		overlayText.innerHTML = 'TEST: look around the field &mdash; does the crosshair follow your eyes?<br>' +
			'<span style="opacity:.75">the game is frozen behind this box until you confirm</span>';
		checkActions.style.display = 'flex';
		setToggleLabel();
	}

	function acceptCalibration() {
		phase = 'on';
		overlay.style.display = 'none';
		showPreview(false);
		clampToCanvas();
		moveMarker();
		setToggleLabel();
	}

	// --- webgazer boot ------------------------------------------------------------

	function loadScript(src) {
		return new Promise(function (resolve, reject) {
			var s = document.createElement('script');
			s.src = src;
			s.onload = resolve;
			s.onerror = reject;
			document.head.appendChild(s);
		});
	}

	function loadWebgazer() {
		var i = 0;
		function tryNext() {
			if (window.webgazer) return Promise.resolve();
			if (i >= WEBGAZER_SRCS.length) return Promise.reject(new Error('load'));
			return loadScript(WEBGAZER_SRCS[i++]).catch(tryNext);
		}
		return tryNext();
	}

	function showPreview(show) {
		var w = wg();
		if (!w) return;
		try { w.showVideoPreview(show); } catch (e) {}
		if (!show) {
			var sels = ['.webgazerVideoFeed', '.webgazerVideoContainer', '.webgazerFaceOverlay', '.webgazerFaceFeedbackBox'];
			for (var i = 0; i < sels.length; i++) {
				try {
					var els = document.querySelectorAll(sels[i]);
					for (var j = 0; j < els.length; j++) els[j].style.display = 'none';
				} catch (e) {}
			}
		}
	}

	function startTracking() {
		if (wgLoading || phase !== 'off') return;
		wgLoading = true;
		phase = 'loading';
		overlay.style.display = 'block';
		checkActions.style.display = 'none';
		dot.style.display = 'none';
		overlayText.innerHTML = 'STARTING CAMERA&hellip;<br><span style="opacity:.75">allow webcam access when your browser asks</span>';
		setToggleLabel();

		loadWebgazer().then(function () {
			var w = wg();
			w.params.saveDataAcrossSessions = false; // never inherit stale calibration data
			w.setGazeListener(onGaze);
			w.setRegression('ridge');
			try { w.applyKalmanFilter(true); } catch (e) {}
			return w.begin();
		}).then(function () {
			try { wg().removeMouseEventListeners(); } catch (e) {} // stop clicks elsewhere polluting the model
			try { wg().showPredictionPoints(false); } catch (e) {}
			try { wg().showFaceOverlay(false); } catch (e) {}
			try { wg().showFaceFeedbackBox(false); } catch (e) {}
			try { wg().clearData(); } catch (e) {} // wipe any old saved samples
			wgLoading = false;
			phase = 'finding';
			haveGaze = false;
			showPreview(true);
			overlayText.innerHTML = 'LOOKING FOR YOUR FACE&hellip;<br><span style="opacity:.75">sit centred in view with good lighting</span>';
			setToggleLabel();
			if (findTimer) clearInterval(findTimer);
			var waited = 0;
			findTimer = setInterval(function () {
				waited += 300;
				if (haveGaze && performance.now() - lastPredAt < STALE_MS) {
					clearInterval(findTimer); findTimer = null;
					dot.style.display = 'block';
					startCalibration();
				} else if (waited > 15000) {
					clearInterval(findTimer); findTimer = null;
					overlayText.innerHTML = 'NO FACE DETECTED.<br><span style="opacity:.75">Check lighting, sit closer to the camera, then click EYE AIM again.</span>';
				}
			}, 300);
		}).catch(function () {
			wgLoading = false;
			phase = 'off';
			overlay.style.display = 'none';
			setToggleLabel();
			alert('Eye tracking could not start. Make sure the browser allows camera access for this site, then try again.');
		});
	}

	function setToggleLabel() {
		if (!toggleBtn) return;
		var staleNow = (phase === 'on' && !paused && performance.now() - lastPredAt > STALE_MS);
		var label;
		switch (phase) {
			case 'off': label = 'EYE AIM: OFF'; break;
			case 'loading': label = 'EYE AIM: STARTING'; break;
			case 'finding': label = 'EYE AIM: NO FACE'; break;
			case 'calibrating': label = 'EYE AIM: CALIBRATE'; break;
			case 'checking': label = 'EYE AIM: TEST'; break;
			default: label = paused ? 'EYE AIM: PAUSED' : (staleNow ? 'EYE AIM: NO FACE' : 'EYE AIM: ON');
		}
		var ok = phase === 'on' && !paused && !staleNow;
		toggleBtn.textContent = label;
		toggleBtn.style.background = ok ? '#1a6d1a' : (phase === 'on' ? '#5b3d10' : '#5b3d10');
	}

	function toggleTracking() {
		if (phase === 'off') { startTracking(); return; }
		if (phase !== 'on' && phase !== 'checking') return;
		if (phase === 'checking') { acceptCalibration(); return; }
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
		if (!wg() || wgLoading) return;
		startCalibration();
	}

	// --- main loop ------------------------------------------------------------------

	function step() {
		if (phase === 'on' && !paused && haveGaze) {
			var dx = rawX - gazeX;
			var dy = rawY - gazeY;
			if (Math.abs(dx) > DEADZONE || Math.abs(dy) > DEADZONE) {
				gazeX += dx * SMOOTH;
				gazeY += dy * SMOOTH;
				clampToCanvas();
				sendMove();
			} else if (mouseDown) {
				sendMove(); // keep feeding position while holding still
			}
		}
		if (pendingUp && performance.now() - downAt >= MIN_HOLD) sendUp();

		if (phase === 'on' && !paused) {
			var stale = performance.now() - lastPredAt > STALE_MS;
			setMarkerStyle(stale);
			if (stale !== (toggleBtn.textContent === 'EYE AIM: NO FACE')) setToggleLabel();
		} else {
			setMarkerStyle(false);
		}
		requestAnimationFrame(step);
	}

	// --- input plumbing ----------------------------------------------------------------

	// While eye aim is active, real mouse input on the canvas is re-targeted to
	// the gaze point: click starts/throws, real mouse position is ignored.
	function onRealMouseDown(e) {
		if (dispatching) return;
		if (e.target !== canvas) return;
		if (phase !== 'on' || paused) return;
		e.preventDefault();
		e.stopPropagation();
		sendDown();
	}

	function onRealMouseUp(e) {
		if (dispatching) return;
		if (phase !== 'on' || paused) return;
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
		if (phase !== 'on' || paused) return;
		e.preventDefault();
		e.stopPropagation();
		sendMove();
	}

	var KEY_CODES = { 'Space': 'act', 'KeyE': 'toggle', 'KeyC': 'cal', 'KeyV': 'preview', 'KeyH': 'help' };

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
		if (name === 'preview') { e.preventDefault(); if (wg()) showPreview(!previewVisible()); return; }
		if (name === 'help') { e.preventDefault(); toggleBar(); return; }
	}

	function onKeyUp(e) {
		if (isTypingTarget(e.target)) return;
		if (KEY_CODES[e.code] === 'act') { e.preventDefault(); sendUp(); }
	}

	function onBlur() {
		sendUp();
	}

	function previewVisible() {
		var v = document.querySelector('.webgazerVideoFeed');
		return !!(v && v.style.display !== 'none' && v.offsetParent);
	}

	function toggleBar() {
		if (bar) bar.style.display = (bar.style.display === 'none') ? '' : 'none';
	}

	// --- UI -------------------------------------------------------------------------------

	function buildUI() {
		marker = document.createElement('div');
		marker.id = 'rbe-cursor';
		marker.style.cssText =
			'position:fixed;left:0;top:0;width:44px;height:44px;' +
			'background-image:url("' + CURSOR_ON + '");background-repeat:no-repeat;' +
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
			'<b>EYE AIM</b>&nbsp; look = aim &middot; CLICK/SPACE hold = power, release = throw &middot; E pause &middot; C recalibrate &middot; V webcam &middot; H hide';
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
		overlayText.innerHTML = 'STARTING CAMERA&hellip;';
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

		checkActions = document.createElement('div');
		checkActions.style.cssText =
			'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);display:none;gap:12px;' +
			'background:rgba(10,14,8,0.9);border:2px solid rgba(232,251,82,0.45);border-radius:10px;padding:16px;';
		var okBtn = document.createElement('button');
		okBtn.type = 'button';
		okBtn.textContent = 'LOOKS GOOD — PLAY';
		okBtn.style.cssText = 'font:bold 12px "Courier New",monospace;color:#fff;background:#1a6d1a;border:2px solid #fff;border-radius:6px;padding:12px 16px;cursor:pointer;';
		okBtn.addEventListener('click', function (e) { e.stopPropagation(); acceptCalibration(); });
		var retryBtn = document.createElement('button');
		retryBtn.type = 'button';
		retryBtn.textContent = 'RECALIBRATE';
		retryBtn.style.cssText = 'font:bold 12px "Courier New",monospace;color:#fff;background:#5b3d10;border:2px solid #fff;border-radius:6px;padding:12px 16px;cursor:pointer;';
		retryBtn.addEventListener('click', function (e) { e.stopPropagation(); startCalibration(); });
		checkActions.appendChild(okBtn);
		checkActions.appendChild(retryBtn);
		overlay.appendChild(checkActions);
		document.body.appendChild(overlay);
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
		requestAnimationFrame(step);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
