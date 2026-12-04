/*
 * Retro Bowl — Eye Aim (webcam gaze tracking)
 * ---------------------------------------------------------------------------
 * Self-contained eye tracker: Google MediaPipe Face Landmarker detects your
 * face each frame (no external eye-tracking library), and a small ridge
 * regression — trained by your clicks during calibration — maps your eye and
 * head features to screen positions. The crosshair follows your gaze; click
 * (or SPACE) and the ball is thrown to wherever you are looking. Hold the
 * button and look farther away to throw with more power, exactly like a
 * mouse drag.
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

	var VISION_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
	var WASM_URL = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
	var MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

	var SMOOTH = 0.25;        // fraction of raw gaze error applied per frame
	var DEADZONE = 2.5;       // px of raw movement ignored (jitter filter)
	var MIN_HOLD = 130;       // ms a synthesized press is held, minimum
	var CLICKS_PER_DOT = 3;
	var MOVE_EVERY = 200;     // ms between extra training samples per dot
	var MAX_SAMPLES = 400;
	var STALE_MS = 1200;      // no face for this long = "no face"

	// MediaPipe FaceMesh landmark indices
	var L_OUTER = 33, L_INNER = 133, R_INNER = 362, R_OUTER = 263;
	var L_IRIS = 468, R_IRIS = 473;
	var NOSE = 1, TOP = 10, CHIN = 152, SIDE_L = 234, SIDE_R = 454;
	var FEAT_DIM = 14;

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
	var video = null;
	var videoWrap = null;

	var gazeX = 0, gazeY = 0;      // smoothed gaze (client px)
	var rawX = 0, rawY = 0;        // latest raw prediction
	var haveGaze = false;
	var lastPredAt = 0;
	var staleUI = false;
	var phase = 'off';             // off | loading | finding | calibrating | checking | on
	var paused = false;
	var mouseDown = false;
	var downAt = 0;
	var pendingUp = false;
	var dispatching = false;
	var engineLoading = false;
	var landmarker = null;
	var stream = null;
	var lastVideoTime = -1;
	var samples = [];              // {f: Float64Array, x, y}
	var weightsX = null, weightsY = null;
	var moveTimer = null;
	var lastSampleAt = 0;
	var lastShownCount = -1;
	var calX = 0, calY = 0;
	var calIndex = 0, calClicks = 0;
	var sampleCountAtStart = 0;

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

	// --- feature extraction ------------------------------------------------------
	// Returns a Float64Array of FEAT_DIM features describing iris position within
	// each eye plus head pose proxies, all scale-normalised by inter-ocular width.

	function dist(ax, ay, bx, by) {
		var dx = ax - bx, dy = ay - by;
		return Math.sqrt(dx * dx + dy * dy) || 1e-6;
	}

	function feats(lm) {
		var iod = dist(lm[L_OUTER].x, lm[L_OUTER].y, lm[L_INNER].x, lm[L_INNER].y);
		if (iod < 0.005) return null; // face too far / degenerate
		var f = new Float64Array(FEAT_DIM);
		var i = 0;
		f[i++] = (lm[L_IRIS].x - lm[L_OUTER].x) / iod;
		f[i++] = (lm[L_IRIS].y - lm[L_OUTER].y) / iod;
		f[i++] = (lm[L_IRIS].x - lm[L_INNER].x) / iod;
		f[i++] = (lm[L_IRIS].y - lm[L_INNER].y) / iod;
		f[i++] = (lm[R_IRIS].x - lm[R_INNER].x) / iod;
		f[i++] = (lm[R_IRIS].y - lm[R_INNER].y) / iod;
		f[i++] = (lm[R_IRIS].x - lm[R_OUTER].x) / iod;
		f[i++] = (lm[R_IRIS].y - lm[R_OUTER].y) / iod;
		f[i++] = (lm[NOSE].x - (lm[SIDE_L].x + lm[SIDE_R].x) / 2) / iod;  // head yaw
		f[i++] = (lm[NOSE].y - (lm[TOP].y + lm[CHIN].y) / 2) / iod;       // head pitch
		f[i++] = (lm[TOP].x + lm[CHIN].x + lm[SIDE_L].x + lm[SIDE_R].x) / 4;  // face pos x
		f[i++] = (lm[TOP].y + lm[CHIN].y + lm[SIDE_L].y + lm[SIDE_R].y) / 4;  // face pos y
		f[i++] = dist(lm[SIDE_L].x, lm[SIDE_L].y, lm[SIDE_R].x, lm[SIDE_R].y); // face size
		f[i++] = 1; // bias
		return f;
	}

	function applyWeights(w, f) {
		var s = 0;
		for (var i = 0; i < FEAT_DIM; i++) s += w[i] * f[i];
		return s;
	}

	// --- ridge regression (normal equations + Gaussian elimination) ----------------

	function trainRidge(list) {
		var n = list.length;
		if (n < FEAT_DIM * 2) return null;
		// A = X^T X + lambda*I ; b = X^T y
		var A = [], bX = new Float64Array(FEAT_DIM), bY = new Float64Array(FEAT_DIM);
		var i, j, k, r, f1, f2;
		for (i = 0; i < FEAT_DIM; i++) A.push(new Float64Array(FEAT_DIM));
		for (r = 0; r < n; r++) {
			f1 = list[r].f;
			for (i = 0; i < FEAT_DIM; i++) {
				bX[i] += f1[i] * list[r].x;
				bY[i] += f1[i] * list[r].y;
				for (j = 0; j < FEAT_DIM; j++) A[i][j] += f1[i] * f1[j];
			}
		}
		var trace = 0;
		for (i = 0; i < FEAT_DIM; i++) trace += A[i][i];
		var lam = 1e-3 * trace / FEAT_DIM;
		for (i = 0; i < FEAT_DIM; i++) A[i][i] += lam;

		function solve(rhs) {
			var M = [];
			for (i = 0; i < FEAT_DIM; i++) {
				var row = new Float64Array(FEAT_DIM + 1);
				for (j = 0; j < FEAT_DIM; j++) row[j] = A[i][j];
				row[FEAT_DIM] = rhs[i];
				M.push(row);
			}
			for (i = 0; i < FEAT_DIM; i++) {
				var piv = i;
				for (r = i + 1; r < FEAT_DIM; r++) if (Math.abs(M[r][i]) > Math.abs(M[piv][i])) piv = r;
				if (Math.abs(M[piv][i]) < 1e-12) return null;
				var t = M[i]; M[i] = M[piv]; M[piv] = t;
				for (r = 0; r < FEAT_DIM; r++) {
					if (r === i) continue;
					var fac = M[r][i] / M[i][i];
					if (!fac) continue;
					for (j = i; j <= FEAT_DIM; j++) M[r][j] -= fac * M[i][j];
				}
			}
			var w = new Float64Array(FEAT_DIM);
			for (i = 0; i < FEAT_DIM; i++) w[i] = M[i][FEAT_DIM] / M[i][i];
			return w;
		}

		var wx = solve(bX);
		var wy = solve(bY);
		if (!wx || !wy) return null;
		return { wx: wx, wy: wy };
	}

	function hasModel() {
		return !!(weightsX && weightsY);
	}

	// --- detection loop ---------------------------------------------------------------

	var detectRaf = null;

	function detectLoop() {
		detectRaf = requestAnimationFrame(detectLoop);
		if (!landmarker || !video || video.readyState < 2) return;
		if (video.currentTime === lastVideoTime) return;
		lastVideoTime = video.currentTime;
		var res;
		try {
			res = landmarker.detectForVideo(video, performance.now());
		} catch (e) {
			return;
		}
		var lms = res && res.faceLandmarks && res.faceLandmarks[0];
		if (!lms) return;
		lastPredAt = performance.now();
		var f = feats(lms);
		if (!f) return;

		if (phase === 'on' && hasModel()) {
			rawX = applyWeights(weightsX, f);
			rawY = applyWeights(weightsY, f);
			haveGaze = true;
		} else if (phase === 'calibrating') {
			// continuous training samples at the calibration dot
			var now = performance.now();
			if (now - lastSampleAt > MOVE_EVERY) {
				lastSampleAt = now;
				pushSample(f, calX, calY, false);
			}
			if (samples.length !== lastShownCount) {
				lastShownCount = samples.length;
				overlayText.innerHTML = 'CALIBRATING ' + (calIndex + 1) + '/9 &mdash; LOOK at the dot, then CLICK it ' +
					CLICKS_PER_DOT + ' times<br><span style="opacity:.75">tracking your face: ' + samples.length +
					' samples &mdash; keep your head still</span>';
			}
		}
	}

	function pushSample(f, x, y, isClick) {
		samples.push({ f: f, x: x, y: y, c: isClick });
		if (samples.length > MAX_SAMPLES) samples.shift();
	}

	// --- calibration ------------------------------------------------------------------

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
		if (marker) marker.style.display = 'none';
		overlay.style.display = 'block';
		checkActions.style.display = 'none';
		showPreview(true);
		sampleCountAtStart = samples.length;
		showDot(0);
		setToggleLabel();
	}

	function onCalClick(e) {
		e.preventDefault();
		e.stopPropagation();
		if (phase !== 'calibrating') return;
		calClicks++;
		if (calClicks >= CLICKS_PER_DOT) {
			calIndex++;
			if (calIndex >= DOTS.length) finishCalibration();
			else showDot(calIndex);
		}
	}

	function finishCalibration() {
		phase = 'checking';
		var trained = samples.length >= sampleCountAtStart + DOTS.length * 2;
		var model = trained ? trainRidge(samples) : null;
		if (model) {
			weightsX = model.wx;
			weightsY = model.wy;
		}
		if (marker) marker.style.display = 'block';
		overlay.style.background = 'rgba(0,0,0,0.35)';
		if (model) {
			overlayText.innerHTML = 'TEST: look around the field &mdash; does the crosshair follow your eyes?<br>' +
				'<span style="opacity:.75">' + samples.length + ' samples trained &mdash; click LOOKS GOOD to play</span>';
			checkActions.style.display = 'flex';
		} else {
			overlayText.innerHTML = 'NOT ENOUGH TRACKING DATA.<br><span style="opacity:.75">Your face may not have been detected &mdash; ' +
				'improve lighting, sit closer, and recalibrate.</span>';
			checkActions.style.display = 'none';
		}
		setToggleLabel();
	}

	function acceptCalibration() {
		phase = 'on';
		overlay.style.display = 'none';
		overlay.style.background = 'rgba(0,0,0,0.55)';
		showPreview(false);
		clampToCanvas();
		moveMarker();
		setToggleLabel();
	}

	// --- engine boot ---------------------------------------------------------------------

	function loadVision() {
		if (window.__rbVisionPromise) return window.__rbVisionPromise;
		window.__rbVisionPromise = import(VISION_URL);
		return window.__rbVisionPromise;
	}

	function showPreview(show) {
		if (videoWrap) videoWrap.style.display = show ? 'block' : 'none';
	}

	function stopEngine() {
		if (detectRaf) { cancelAnimationFrame(detectRaf); detectRaf = null; }
		if (moveTimer) { clearInterval(moveTimer); moveTimer = null; }
		if (stream) {
			var tracks = stream.getTracks();
			for (var i = 0; i < tracks.length; i++) tracks[i].stop();
			stream = null;
		}
		if (video) { video.srcObject = null; }
		landmarker = null;
	}

	function startTracking() {
		if (engineLoading || phase !== 'off') return;
		engineLoading = true;
		phase = 'loading';
		overlay.style.display = 'block';
		checkActions.style.display = 'none';
		dot.style.display = 'none';
		overlayText.innerHTML = 'STARTING CAMERA&hellip;<br><span style="opacity:.75">allow webcam access when your browser asks</span>';
		setToggleLabel();

		var startVideo = function () {
			return navigator.mediaDevices.getUserMedia({
				video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' },
				audio: false
			}).then(function (s) {
				stream = s;
				video.srcObject = s;
				return new Promise(function (resolve) {
					if (video.readyState >= 2 && video.videoWidth) return resolve();
					video.onloadeddata = function () { resolve(); };
				});
			});
		};

		loadVision().then(function (mp) {
			overlayText.innerHTML = 'LOADING FACE MODEL&hellip;';
			return mp.FilesetResolver.forVisionTasks(WASM_URL).then(function (fs) {
				var make = function (delegate) {
					return mp.FaceLandmarker.createFromOptions(fs, {
						baseOptions: { modelAssetPath: MODEL_URL, delegate: delegate },
						runningMode: 'VIDEO',
						numFaces: 1
					});
				};
				return make('GPU').catch(function () { return make('CPU'); });
			});
		}).then(function (lm) {
			landmarker = lm;
			return startVideo();
		}).then(function () {
			engineLoading = false;
			phase = 'finding';
			showPreview(true);
			overlayText.innerHTML = 'LOOKING FOR YOUR FACE&hellip;<br><span style="opacity:.75">sit centred in view with good lighting</span>';
			setToggleLabel();
			if (detectRaf) cancelAnimationFrame(detectRaf);
			detectLoop();
			// as soon as the face is seen, start calibrating
			var waited = 0;
			var findTimer = setInterval(function () {
				waited += 300;
				if (phase !== 'finding') { clearInterval(findTimer); return; }
				if (performance.now() - lastPredAt < STALE_MS) {
					clearInterval(findTimer);
					dot.style.display = 'block';
					startCalibration();
				} else if (waited > 20000) {
					clearInterval(findTimer);
					overlayText.innerHTML = 'NO FACE DETECTED.<br><span style="opacity:.75">Check lighting, sit closer to the camera, then click EYE AIM again.</span>';
				}
			}, 300);
		}).catch(function (err) {
			engineLoading = false;
			phase = 'off';
			stopEngine();
			overlay.style.display = 'none';
			setToggleLabel();
			alert('Eye tracking could not start (' + (err && err.message ? err.message : 'error') +
				'). Make sure the browser allows camera access for this site, then try again.');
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
			case 'checking': label = hasModel() ? 'EYE AIM: TEST' : 'EYE AIM: NO DATA'; break;
			default: label = paused ? 'EYE AIM: PAUSED' : (staleNow ? 'EYE AIM: NO FACE' : 'EYE AIM: ON');
		}
		toggleBtn.textContent = label;
		toggleBtn.style.background = (phase === 'on' && !paused && !staleNow) ? '#1a6d1a' : '#5b3d10';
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
		if (!landmarker || engineLoading) return;
		startCalibration();
	}

	// --- main loop -------------------------------------------------------------------------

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

	// --- input plumbing -----------------------------------------------------------------------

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
		if (name === 'preview') { e.preventDefault(); showPreview(!previewVisible()); return; }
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
		return !!(videoWrap && videoWrap.style.display !== 'none');
	}

	function toggleBar() {
		if (bar) bar.style.display = (bar.style.display === 'none') ? '' : 'none';
	}

	// --- UI --------------------------------------------------------------------------------------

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

		// hidden webcam preview element (shown during calibration / with V)
		videoWrap = document.createElement('div');
		videoWrap.style.cssText =
			'position:fixed;right:12px;bottom:12px;z-index:2147482950;display:none;' +
			'border:2px solid rgba(232,251,82,0.6);border-radius:8px;overflow:hidden;' +
			'width:160px;height:120px;background:#000;';
		video = document.createElement('video');
		video.setAttribute('playsinline', '');
		video.muted = true;
		video.autoplay = true;
		video.style.cssText = 'width:100%;height:100%;object-fit:cover;transform:scaleX(-1);';
		videoWrap.appendChild(video);
		document.body.appendChild(videoWrap);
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
