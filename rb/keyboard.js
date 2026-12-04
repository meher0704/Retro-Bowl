/*
 * Retro Bowl — Keyboard Play
 * ---------------------------------------------------------------------------
 * The game is driven entirely by mouse drags (aim/throw/run/kick). This mod
 * adds a keyboard-driven virtual cursor: arrow keys / WASD move an on-screen
 * crosshair, holding SPACE performs a left-click-and-drag. Because the game
 * reads the OS mouse position every frame, the virtual cursor gives you full
 * keyboard control over everything the mouse can do — including exactly who
 * the ball is thrown to.
 *
 *   Arrows / WASD ....... move cursor (hold SHIFT for fine precision)
 *   SPACE (hold) ........ press & drag (release to throw / act)
 *   H ................... show / hide this help bar
 */
(function () {
	'use strict';
	if (window.__rbKeyboard) return;
	window.__rbKeyboard = true;

	var SPEED = 640;          // px per second at full deflection
	var FINE = 0.3;           // precision multiplier while SHIFT held
	var ACCEL = 8;            // time (1/s) to reach full speed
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
	var barText = null;

	var cx = 0, cy = 0;        // virtual cursor (client px)
	var havePos = false;
	var mouseDown = false;
	var downAt = 0;
	var keys = Object.create(null);
	var velX = 0, velY = 0;
	var lastT = 0;
	var lastSentX = -1, lastSentY = -1;
	var dispatching = false;

	function gameCanvas() {
		if (canvas && canvas.isConnected) return canvas;
		canvas = document.getElementById('canvas');
		return canvas;
	}

	function clampToCanvas() {
		var c = gameCanvas();
		if (!c) return;
		var r = c.getBoundingClientRect();
		if (!r.width || !r.height) return;
		cx = Math.min(Math.max(cx, r.left), r.right - 1);
		cy = Math.min(Math.max(cy, r.top), r.top + r.height - 1);
	}

	function moveMarker() {
		if (marker) {
			marker.style.transform = 'translate(' + (cx - 22) + 'px,' + (cy - 22) + 'px)' +
				(mouseDown ? ' scale(0.82)' : ' scale(1)');
		}
	}

	function sendMove() {
		var c = gameCanvas();
		if (!c) return;
		if (cx === lastSentX && cy === lastSentY) return;
		lastSentX = cx; lastSentY = cy;
		dispatching = true;
		try {
			c.dispatchEvent(new MouseEvent('mousemove', {
				bubbles: true, cancelable: true, view: window,
				clientX: cx, clientY: cy, button: 0, buttons: mouseDown ? 1 : 0
			}));
		} finally { dispatching = false; }
		moveMarker();
	}

	function sendDown() {
		var c = gameCanvas();
		if (!c) return;
		clampToCanvas();
		mouseDown = true;
		downAt = performance.now();
		dispatching = true;
		try {
			c.dispatchEvent(new MouseEvent('mousedown', {
				bubbles: true, cancelable: true, view: window,
				clientX: cx, clientY: cy, button: 0, buttons: 1
			}));
		} finally { dispatching = false; }
		moveMarker();
	}

	function sendUp() {
		if (!mouseDown) return;
		mouseDown = false;
		var c = gameCanvas();
		dispatching = true;
		try {
			(window.dispatchEvent(new MouseEvent('mouseup', {
				bubbles: true, cancelable: true, view: window,
				clientX: cx, clientY: cy, button: 0, buttons: 0
			})));
			if (c) c.dispatchEvent(new MouseEvent('mouseup', {
				bubbles: true, cancelable: true, view: window,
				clientX: cx, clientY: cy, button: 0, buttons: 0
			}));
		} finally { dispatching = false; }
		moveMarker();
	}

	var KEY_CODES = {
		'ArrowUp': 'up', 'ArrowDown': 'down', 'ArrowLeft': 'left', 'ArrowRight': 'right',
		'KeyW': 'up', 'KeyS': 'down', 'KeyA': 'left', 'KeyD': 'right',
		'Space': 'act', 'ShiftLeft': 'fine', 'ShiftRight': 'fine',
		'KeyH': 'help'
	};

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
		if (isTypingTarget(e.target)) return; // never hijack the mod menu's text fields
		var name = KEY_CODES[e.code];
		if (!name) return;
		if (e.repeat) { e.preventDefault(); return; }
		if (name === 'help') {
			toggleBar();
			e.preventDefault();
			return;
		}
		if (name === 'act') {
			e.preventDefault();
			if (!mouseDown) sendDown();
			return;
		}
		keys[name] = true;
		e.preventDefault();
	}

	function onKeyUp(e) {
		if (isTypingTarget(e.target)) return;
		var name = KEY_CODES[e.code];
		if (!name) return;
		if (name === 'act') { e.preventDefault(); sendUp(); return; }
		keys[name] = false;
		e.preventDefault();
	}

	function onBlur() {
		for (var k in keys) keys[k] = false;
		sendUp();
	}

	function step(now) {
		var dt = Math.min((now - lastT) / 1000, 0.05);
		lastT = now;

		var tx = (keys.right ? 1 : 0) - (keys.left ? 1 : 0);
		var ty = (keys.down ? 1 : 0) - (keys.up ? 1 : 0);
		if (tx || ty) {
			if (!havePos) {
				var c = gameCanvas();
				if (c) {
					var r = c.getBoundingClientRect();
					cx = r.left + r.width / 2;
					cy = r.top + r.height / 2;
					havePos = true;
				}
			}
			var len = Math.sqrt(tx * tx + ty * ty) || 1;
			var speed = SPEED * (keys.fine ? FINE : 1);
			velX += (tx / len) * speed * ACCEL * dt;
			velY += (ty / len) * speed * ACCEL * dt;
			var mag = Math.sqrt(velX * velX + velY * velY);
			var max = speed;
			if (mag > max) { velX = velX / mag * max; velY = velY / mag * max; }
		} else {
			velX = 0; velY = 0;
		}

		if (velX || velY) {
			cx += velX * dt;
			cy += velY * dt;
			clampToCanvas();
			sendMove();
		} else if (mouseDown) {
			// keep feeding position while holding still, cheap safety net
			sendMove();
		}
		requestAnimationFrame(step);
	}

	function toggleBar() {
		if (bar) bar.style.display = (bar.style.display === 'none') ? '' : 'none';
	}

	function buildUI() {
		marker = document.createElement('div');
		marker.id = 'rbk-cursor';
		marker.style.cssText =
			'position:fixed;left:0;top:0;width:44px;height:44px;' +
			'background-image:url("' + CURSOR + '");background-repeat:no-repeat;' +
			'pointer-events:none;z-index:2147483000;opacity:0.95;' +
			'transition:transform 0.04s linear;display:none;';
		document.body.appendChild(marker);

		bar = document.createElement('div');
		bar.id = 'rbk-bar';
		bar.style.cssText =
			'position:fixed;left:50%;bottom:10px;transform:translateX(-50%);' +
			'font:12px/1.4 "Courier New",monospace;color:#e8fb52;' +
			'background:rgba(10,14,8,0.82);border:1px solid rgba(232,251,82,0.45);' +
			'border-radius:6px;padding:7px 14px;pointer-events:none;z-index:2147483000;' +
			'white-space:nowrap;letter-spacing:0.4px;text-shadow:0 1px 0 #000;';
		bar.innerHTML =
			'<b>KEYBOARD</b>&nbsp; WASD/Arrows move &middot; SPACE hold = aim, release = throw &middot; SHIFT fine aim &middot; H hide';
		document.body.appendChild(bar);
		barText = bar;
	}

	function boot() {
		if (marker) return;
		buildUI();

		// Keep the virtual cursor glued to the real mouse whenever the real
		// mouse moves, so the crosshair always shows where input lands.
		window.addEventListener('mousemove', function (e) {
			if (dispatching) return;
			cx = e.clientX; cy = e.clientY; havePos = true;
			lastSentX = cx; lastSentY = cy;
			if (marker) { marker.style.display = 'block'; moveMarker(); }
		}, true);

		window.addEventListener('keydown', onKeyDown, true);
		window.addEventListener('keyup', onKeyUp, true);
		window.addEventListener('blur', onBlur);
		window.addEventListener('resize', clampToCanvas);

		// park the crosshair at the centre of the game canvas
		var c = gameCanvas();
		if (c) {
			var r = c.getBoundingClientRect();
			cx = r.left + r.width / 2;
			cy = r.top + r.height / 2;
		}
		havePos = true;
		if (marker) { marker.style.display = 'block'; moveMarker(); }

		lastT = performance.now();
		requestAnimationFrame(step);
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', boot);
	} else {
		boot();
	}
})();
