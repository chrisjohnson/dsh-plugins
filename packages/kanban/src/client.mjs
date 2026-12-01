// dsh-kanban: the browser half.
//
// Registers a global sidebar panel entry (`sidebar.panellist` → id "kanban")
// and the matching `main` panel. The sidebar's panel button selects the main
// key, so this is an additive seat in an existing list — the shell is never
// replaced and the workspaces list is untouched.
//
// Board, Now groups, ticket detail, timeline/Gantt and analytics all read the
// same Host queries the tests exercise. This file is a classic script: no
// imports, React from the module loader.

window.__ModuleLoader__.load({
	id: "dsh-kanban",
	factory: function (require) {
		var module = { exports: {} };
		var exports = module.exports;
		var React = require("react");
		var h = React.createElement;

		var connection = null;
		var openSessionById = null;
		// kanban-goBoardRequest: set by the mounted KanbanPage to its own "back to
		// the Board" reset — exactly what the top Board button does. The sidebar
		// panel row lives outside this component, so the click bridge in apply()
		// reaches the live state through this module-scope callback, not a prop.
		var goBoardRequest = null;
		var rpcSeq = 0;
		// The roles the Model routing dialog offers, in display order. KAN-60
		// added the orchestrator: a route like any other, but it drives the
		// permanent board session instead of a ticket phase.
		var ROUTING_ROLES = ["planner", "implementer", "reviewer", "approver", "orchestrator"];

		function rpc(method, payload) {
			if (!connection) return Promise.reject(new Error("dsh-kanban: connection service unavailable"));
			return connection.rpc.call("/api", "kanban/" + method, payload || {});
		}

		// For controls with no room to print a message (the card's jump icon, the
		// progress steps): a failed open is still said out loud, never swallowed.
		function openOrComplain(sessionId) {
			var opening = openSessionById ? openSessionById(sessionId) : Promise.resolve({ ok: false, error: "The session view is not available in this window." });
			opening.then(function (result) { if (!result || !result.ok) window.alert((result && result.error) || "The session could not be opened."); });
		}

		// KAN-60: the Work page's way into the permanent orchestrator session.
		// The Host owns which session that is and whether it exists, so the button
		// asks first instead of navigating to an id it guessed. "starting" is worth
		// a short wait — the first click after a boot is often the one that nudges
		// the session into being — but anything else is said out loud, because a
		// button that silently does nothing is worse than one that complains.
		function openOrchestrator(tries) {
			var left = tries === undefined ? 3 : tries;
			rpc("orchestrator", {}).then(function (res) {
				if (!res || !res.ok) { window.alert((res && res.error && res.error.message) || "The orchestrator status could not be read."); return; }
				var value = res.value || {};
				if (value.state === "live") { openOrComplain(value.sessionId); return; }
				if (value.state === "starting") {
					if (left > 0) { setTimeout(function () { openOrchestrator(left - 1); }, 700); return; }
					openOrComplain(value.sessionId);
					return;
				}
				if (value.state === "archived") { window.alert("The orchestrator session is archived. Unarchive it in the session list to use the board orchestrator."); return; }
				window.alert("The kanban orchestrator is turned off. Set orchestratorEnabled to true in the kanban config row to run it.");
			}, function () { window.alert("Could not reach the Host."); });
		}

		// ---------------------------------------------------------------------
		// KAN-73: the orchestrator tray and its live indicator.
		//
		// Two questions are answered here, from two different sources:
		//
		//   * which session is the orchestrator, and does it exist at all — the
		//     Host owns that, so it is read with the `orchestrator` rpc;
		//   * is that session working right now — the shell already knows: every
		//     row in uiWorkspace.sessions.list carries the same `running` flag the
		//     sidebar's spinner reads, pushed over the live connection.
		//
		// Joining them in one module-scope store is what lets the Work page button,
		// the tray's status dot and the tray's dismissal rules agree, even though
		// opening the tray unmounts the board page (the main slot switches to the
		// conversation). Nothing polls for `running`: it is a subscription.
		// ---------------------------------------------------------------------

		// The shell services the tray needs, captured once at apply() time. Both
		// are optional: without them the button still opens the session the old way.
		var uiWorkspaceRef = null;
		var layoutRef = null;

		// The five workflow phase colors — plan blue, build teal, review pink,
		// approval violet, done green — are painted on the ring in the stylesheet,
		// the same set the ticket step strip and the Work page ribbon already use,
		// so the orchestrator's border speaks in the language of the work it drives.
		var ORC_SPARKLES = 8;
		var MOBILE_MAX_PX = 768;

		function isNarrow(width) {
			return Number(width) <= MOBILE_MAX_PX;
		}

		/** The ring only moves while the orchestrator session has a turn in flight. */
		function orchWorking(state, running) {
			return state === "live" && running === true;
		}

		/** One honest sentence for the button's tooltip, from the same two facts. */
		function orchTitle(state, working) {
			if (state === "live") return working ? "The orchestrator is working — open its session" : "Open the permanent orchestrator session that keeps tickets moving";
			if (state === "starting") return "The orchestrator session is starting";
			if (state === "archived") return "The orchestrator session is archived";
			if (state === "off") return "The kanban orchestrator is turned off";
			return "Open the permanent orchestrator session that keeps tickets moving";
		}

		/**
		 * Sparkle anchors, evenly spread around the button's own box: each unit
		 * direction is projected out to the rectangle's edge, so a sparkle sits on
		 * the coloured ring rather than floating inside or outside it. `dx`/`dy`
		 * carry a twinkle a few pixels outward, `delay` staggers them so the ring
		 * reads as a shower and not a blink.
		 */
		function sparklePositions(count) {
			var n = Number(count) > 0 ? Math.floor(Number(count)) : ORC_SPARKLES;
			var out = [];
			for (var i = 0; i < n; i++) {
				var a = (i / n) * Math.PI * 2 - Math.PI / 2;
				var cx = Math.cos(a), sy = Math.sin(a);
				var peak = Math.max(Math.abs(cx), Math.abs(sy));
				var k = peak > 0 ? 1 / peak : 1;
				out.push({
					x: Math.round((50 + 50 * cx * k) * 10) / 10,
					y: Math.round((50 + 50 * sy * k) * 10) / 10,
					dx: Math.round(cx * 7),
					dy: Math.round(sy * 7),
					delay: Math.round((i / n) * 150) / 100
				});
			}
			return out;
		}

		/**
		 * The dim ring around the tray, as four axis-aligned rectangles tiling the
		 * frame minus the hole. They share one set of rounded edges, so they abut
		 * the session exactly: no seam, and nothing painted over the tray. Returns
		 * null when there is no usable hole (a full-frame dim is the fallback), or
		 * an empty list when the hole is the whole frame.
		 */
		function trayStrips(rect, frameW, frameH) {
			if (!rect) return null;
			var w = Math.round(Number(frameW) || 0), h = Math.round(Number(frameH) || 0);
			var l = Math.max(0, Math.min(w, Math.round(Number(rect.left) || 0)));
			var t = Math.max(0, Math.min(h, Math.round(Number(rect.top) || 0)));
			var r = Math.max(0, Math.min(w, Math.round(Number(rect.right) || 0)));
			var b = Math.max(0, Math.min(h, Math.round(Number(rect.bottom) || 0)));
			if (w <= 0 || h <= 0 || r - l < 160 || b - t < 160) return null;
			var strips = [];
			if (t > 0) strips.push({ left: 0, top: 0, width: w, height: t });
			if (b < h) strips.push({ left: 0, top: b, width: w, height: h - b });
			if (l > 0) strips.push({ left: 0, top: t, width: l, height: b - t });
			if (r < w) strips.push({ left: r, top: t, width: w - r, height: b - t });
			return strips;
		}

		/** The close pill, floating at the tray's top-right corner. */
		function trayPillPos(rect, frameW) {
			if (!rect) return null;
			return {
				top: Math.max(8, Math.round(Number(rect.top) || 0) + 10),
				right: Math.max(12, Math.round((Number(frameW) || 0) - Number(rect.right)) + 12)
			};
		}

		function createOrchStore(env) {
			var listeners = [];
			var value = { state: null, sessionId: null, running: false, working: false, paused: false };
			var stopList = null;
			function publish(next) {
				var changed = false;
				for (var key in next) {
					if (Object.prototype.hasOwnProperty.call(next, key) && next[key] !== value[key]) changed = true;
				}
				if (!changed) return;
				value = Object.assign({}, value, next);
				for (var i = 0; i < listeners.length; i++) listeners[i]();
			}
			function readRunning() {
				var list = env.sessionsList ? env.sessionsList() : null;
				var snap = list && typeof list.getSnapshot === "function" ? list.getSnapshot() : null;
				var row = snap && snap.byId && value.sessionId ? snap.byId[value.sessionId] : null;
				var running = Boolean(row && row.running);
				publish({ running: running, working: orchWorking(value.state, running) });
			}
			return {
				get: function () { return value; },
				subscribe: function (fn) {
					listeners.push(fn);
					if (listeners.length === 1 && !stopList) {
						var list = env.sessionsList ? env.sessionsList() : null;
						if (list && typeof list.subscribe === "function") stopList = list.subscribe(readRunning);
					}
					return function () {
						var at = listeners.indexOf(fn);
						if (at >= 0) listeners.splice(at, 1);
						if (listeners.length === 0 && stopList) { stopList(); stopList = null; }
					};
				},
				/** Fold one `orchestrator` rpc answer into the snapshot. */
				setInfo: function (info) {
					var answer = info || {};
					publish({
						state: answer.state || null,
						sessionId: answer.sessionId || null,
						paused: Boolean(answer.paused)
					});
					readRunning();
				},
				/**
				 * The board payload carries `orchestratorPaused` on every push, so the
				 * border can follow a pause the instant the board says so instead of
				 * waiting for the next status read.
				 */
				setPaused: function (paused) {
					publish({ paused: Boolean(paused) });
					readRunning();
				},
				/** Ask the Host again. A failure leaves the last good answer in place. */
				refresh: function () {
					var self = this;
					return Promise.resolve(env.rpc("orchestrator", {})).then(function (res) {
						if (!res || !res.ok || !res.value) return false;
						self.setInfo(res.value);
						return true;
					}, function () { return false; });
				},
				/** Whether the shell shows this session in the main view; null when unknown. */
				isMainSession: function (sessionId) {
					var list = env.sessionsList ? env.sessionsList() : null;
					var snap = list && typeof list.getSnapshot === "function" ? list.getSnapshot() : null;
					if (!snap || snap.phase !== "ready" || !snap.byId) return null;
					var row = snap.byId[sessionId];
					return Boolean(row && row.retainedBy && Number(row.retainedBy.mainView || 0) > 0);
				},
				/** Watch the session list; a no-op when the shell has none. */
				watchList: function (fn) {
					var list = env.sessionsList ? env.sessionsList() : null;
					if (!list || typeof list.subscribe !== "function") return function () {};
					return list.subscribe(fn);
				}
			};
		}

		var orchStore = createOrchStore({
			rpc: rpc,
			sessionsList: function () {
				var ws = uiWorkspaceRef;
				return ws && ws.sessions ? ws.sessions.list : null;
			}
		});

		function useOrchWork() {
			return React.useSyncExternalStore(orchStore.subscribe, orchStore.get, orchStore.get);
		}

		// The tray is one module-scope flag plus the session it was opened on: the
		// board page is unmounted while it is up, so its state cannot live in the
		// page. The overlay entry reads it from the other side.
		function createTrayStore() {
			var listeners = [];
			var value = { open: false, sessionId: null };
			function publish(next) {
				var changed = false;
				for (var key in next) {
					if (Object.prototype.hasOwnProperty.call(next, key) && next[key] !== value[key]) changed = true;
				}
				if (!changed) return;
				value = Object.assign({}, value, next);
				for (var i = 0; i < listeners.length; i++) listeners[i]();
			}
			return {
				get: function () { return value; },
				subscribe: function (fn) {
					listeners.push(fn);
					return function () {
						var at = listeners.indexOf(fn);
						if (at >= 0) listeners.splice(at, 1);
					};
				},
				openWith: function (sessionId) { publish({ open: true, sessionId: sessionId }); },
				close: function () { publish({ open: false, sessionId: null }); }
			};
		}

		var trayStore = createTrayStore();

		/**
		 * Dismiss the tray. `toBoard` returns the centre column to the Work page;
		 * an automatic close — the person navigated somewhere else on their own —
		 * leaves the new destination alone.
		 */
		function closeTray(toBoard) {
			// Returning to the board is not conditional on the tray still being open:
			// a restart archives the session the tray frames, the watcher closes the
			// tray on its own a moment first, and the caller's "take me back" must
			// still land — otherwise the centre column is left holding a transcript
			// that no longer exists in the open list.
			if (trayStore.get().open) trayStore.close();
			if (!toBoard) return;
			try {
				if (layoutRef && typeof layoutRef.selectPanel === "function") layoutRef.selectPanel("kanban");
			} catch (error) { /* an unregistered panel is not worth an alert */ }
		}

		/**
		 * The shell's centre column, without hard-coding a hashed CSS class: the
		 * frame renders `[data-rightbar-col]` directly after it, so the element to
		 * its left is the column the tray opens over.
		 */
		function findCenterCol() {
			var right = document.querySelector("[data-rightbar-col]");
			var col = right ? right.previousElementSibling : null;
			return col && col !== right ? col : null;
		}

		/**
		 * A column's box in frame coordinates, read from the layout rather than
		 * getBoundingClientRect: the tray animates the centre column with a
		 * transform, and a rect taken mid-pull-down is 14px short at the bottom,
		 * which would leave a bright sliver across the dim for the rest of the
		 * session. offsetLeft/offsetTop/offsetWidth ignore transforms.
		 */
		function columnBox(col) {
			if (!col) return null;
			if (col.offsetParent || col === document.body) {
				return { left: col.offsetLeft, top: col.offsetTop, right: col.offsetLeft + col.offsetWidth, bottom: col.offsetTop + col.offsetHeight };
			}
			var r = col.getBoundingClientRect();
			return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
		}

		function enterOrchestratorTray(sessionId) {
			if (!sessionId) { window.alert("The orchestrator session is not known yet. Try again in a moment."); return; }
			var opening = openSessionById ? openSessionById(sessionId) : Promise.resolve({ ok: false, error: "The session view is not available in this window." });
			opening.then(function (result) {
				if (!result || !result.ok) { window.alert((result && result.error) || "The orchestrator session could not be opened."); return; }
				trayStore.openWith(sessionId);
			});
		}

		/**
		 * The Work page button: on a phone this is just the session switch (there
		 * is no room for a tray over a tray), everywhere else it pulls the tray down
		 * over the board. The "starting" retry loop is the one the plain switch
		 * already uses — the first click after a boot is often the nudge that brings
		 * the session into being.
		 */
		function openOrchestratorTray(tries) {
			var left = tries === undefined ? 3 : tries;
			if (isNarrow(window.innerWidth)) { openOrchestrator(); return; }
			rpc("orchestrator", {}).then(function (res) {
				if (!res || !res.ok) { window.alert((res && res.error && res.error.message) || "The orchestrator status could not be read."); return; }
				var value = res.value || {};
				orchStore.setInfo(value);
				if (value.state === "live") { enterOrchestratorTray(value.sessionId); return; }
				if (value.state === "starting") {
					if (left > 0) { setTimeout(function () { openOrchestratorTray(left - 1); }, 700); return; }
					enterOrchestratorTray(value.sessionId);
					return;
				}
				if (value.state === "archived") { window.alert("The orchestrator session is archived. Unarchive it in the session list to use the board orchestrator."); return; }
				window.alert("The kanban orchestrator is turned off. Set orchestratorEnabled to true in the kanban config row to run it.");
			}, function () { window.alert("Could not reach the Host."); });
		}


		// KAN-73 round 2: the orchestrator's own controls live in the tray, so they
		// cannot depend on the board page — the page is unmounted the moment the
		// session opens. They sit at module scope and report through one status
		// store that both the pill and the board's notice line read.
		//
		// The board itself still needs re-reading when the page *is* mounted (a
		// phone has no tray, so the same buttons render in the header there), and
		// KanbanPage hands its loader over through the same kind of module-scope
		// bridge the sidebar row already uses for goBoardRequest.
		var boardRefreshRequest = null;

		function createOrchStatus() {
			var listeners = [];
			var value = { text: null, tone: "info", at: 0 };
			var timer = 0;
			function publish(next) {
				if (next.text === value.text && next.tone === value.tone) return;
				value = next;
				for (var i = 0; i < listeners.length; i++) listeners[i]();
			}
			return {
				get: function () { return value; },
				subscribe: function (fn) {
					listeners.push(fn);
					return function () {
						var at = listeners.indexOf(fn);
						if (at >= 0) listeners.splice(at, 1);
					};
				},
				/** Say something for a moment; a status line is not a permanent banner. */
				set: function (text, tone) {
					if (timer) { clearTimeout(timer); timer = 0; }
					publish({ text: text, tone: tone || "info", at: Date.now() });
					if (text) timer = setTimeout(function () { timer = 0; publish({ text: null, tone: "info", at: 0 }); }, 12000);
				},
				clear: function () {
					if (timer) { clearTimeout(timer); timer = 0; }
					publish({ text: null, tone: "info", at: 0 });
				}
			};
		}

		var orchStatus = createOrchStatus();

		function useOrchStatus() {
			return React.useSyncExternalStore(orchStatus.subscribe, orchStatus.get, orchStatus.get);
		}

		/**
		 * The three looks the border can wear, and what each one means:
		 *
		 *   " working"  — colourful, sweeping, glowing, sparkling
		 *   ""          — enabled but idle: colourful and still, glow steady
		 *   " disabled" — off, archived or paused by a person: the glow is dimmed
		 *                 until it is almost gone, so colour alone never reads as
		 *                 "ready" when the orchestrator cannot act.
		 *
		 * An unread state (null, before the first rpc lands) is the idle look: a
		 * page load must not flash the disabled appearance at a working board.
		 */
		function orchGlowClass(state, paused, working) {
			// Disabled wins over working: a turn already in flight keeps running for a
			// moment after a person pauses, and its tool calls are refused anyway, so
			// the honest read is "this orchestrator cannot act", not "it is working".
			if (state === "off" || state === "archived" || paused === true) return " disabled";
			if (working) return " working";
			return "";
		}

		/** Below this the pill keeps its icons and drops the word "Orchestrator". */
		function pillCompact(holeWidth) {
			return Number(holeWidth) < 420;
		}

		/**
		 * Retire the live orchestrator session and start a fresh one (KAN-65). The
		 * new session gets a NEW id — nextOrchestratorSessionId bumps the suffix —
		 * so a tray framing the old one is showing an archived transcript the moment
		 * this succeeds: the caller closes the tray.
		 */
		function orchRestart() {
			var sure = window.confirm("Restart the orchestrator session?\n\nThe current session is archived with its history and a fresh one starts, with the current tools, prompt and a new board snapshot. Nothing else is touched, and no service restart is needed.");
			if (!sure) return Promise.resolve(false);
			orchStatus.set("Restarting the orchestrator session…", "info");
			return rpc("orchestratorDetach", {}).then(function (res) {
				if (res && res.ok) {
					var value = res.value || {};
					var state = value.state || {};
					orchStatus.set("Orchestrator restarted: " + (value.previousId || "the old session") + " archived, " + (value.sessionId || "a new session") + " is " + (state.state || "starting") + ".", "ok");
					// The border follows the new session, not the one it was showing.
					orchStore.refresh();
					if (boardRefreshRequest) boardRefreshRequest();
					return true;
				}
				orchStatus.set(res && res.error ? res.error.message : "The orchestrator session could not be restarted.", "err");
				return false;
			}, function () {
				orchStatus.set("Could not reach the Host.", "err");
				return false;
			});
		}

		/** Cut or restore all traffic between the engine and the orchestrator (KAN-65). */
		function orchSetPaused(paused) {
			orchStatus.set(paused ? "Pausing the orchestrator…" : "Resuming the orchestrator…", "info");
			return rpc("orchestratorSetPaused", { paused: paused }).then(function (res) {
				if (res && res.ok) {
					orchStatus.clear();
					orchStore.refresh();
					if (boardRefreshRequest) boardRefreshRequest();
					return true;
				}
				orchStatus.set(res && res.error ? res.error.message : "That did not work.", "err");
				return false;
			}, function () {
				orchStatus.set("Could not reach the Host.", "err");
				return false;
			});
		}

		function PauseIcon() {
			return h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round", "aria-hidden": "true" },
				h("path", { d: "M6 3.5v9" }),
				h("path", { d: "M10 3.5v9" })
			);
		}

		function PlayIcon() {
			return h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "currentColor", "aria-hidden": "true" },
				h("path", { d: "M5.5 3.6a1 1 0 0 1 1.5-.87l6 3.53a1 1 0 0 1 0 1.73l-6 3.53a1 1 0 0 1-1.5-.86z" })
			);
		}

		function RestartIcon() {
			return h("svg", { width: 13, height: 13, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
				h("path", { d: "M13 8a5 5 0 1 1-1.7-3.75" }),
				h("path", { d: "M13 2.6V5h-2.4" })
			);
		}

		/**
		 * The orchestrator's three controls, rendered in two places: inside the tray
		 * pill on a wide window, and in the Work header at phone width, where the
		 * tray never opens and dropping them would make them unreachable. One
		 * component, so the two can never drift.
		 */
		function OrchestratorActions(props) {
			var work = useOrchWork();
			var paused = Boolean(work.paused);
			// KAN-73 round 4: from inside the tray the session is already on screen,
			// so "switch to it" would switch to what is already showing and appear to
			// do nothing. There the arrow's honest job is to drop the tray chrome and
			// leave the person with the whole session; from the phone header it is
			// still the plain switch.
			var inTray = Boolean(props && props.inTray);
			function restart() {
				orchRestart().then(function (ok) {
					// Always take the board back on success, not only when the tray is
					// still open: archiving the framed session closes the tray through
					// its own watcher a moment earlier, and skipping the return then
					// would leave the centre column on the blank new-session hero.
					if (ok) closeTray(true);
				});
			}
			return h("span", { className: "kb-orc-actions" + (props && props.className ? " " + props.className : "") },
				h("button", {
					type: "button",
					className: "kb-iconbtn kb-orc-switch",
					title: inTray ? "Leave the tray and stay with the orchestrator session" : "Switch to the orchestrator session",
					"aria-label": inTray ? "Leave the tray and keep the orchestrator session full view" : "Switch to the orchestrator session",
					onClick: inTray ? function () { closeTray(false); } : function () { openOrchestrator(); },
					children: h(JumpIcon)
				}),
				h("button", {
					type: "button",
					className: "kb-iconbtn kb-orc-pause" + (paused ? " on" : ""),
					title: paused ? "Let board events and tool calls reach the orchestrator again" : "Stop the running turn and cut all traffic between the board engine and the orchestrator",
					"aria-label": paused ? "Resume orchestrator" : "Pause orchestrator",
					onClick: function () { orchSetPaused(!paused); },
					children: paused ? h(PlayIcon) : h(PauseIcon)
				}),
				h("button", {
					type: "button",
					className: "kb-iconbtn kb-orc-restart",
					title: "Detach this orchestrator session and start a fresh one with the current tools and prompt — no service restart",
					"aria-label": "Restart orchestrator",
					onClick: restart,
					children: h(RestartIcon)
				})
			);
		}
		/**
		 * The tray: the orchestrator conversation, already open in the centre
		 * column, with everything around it dimmed and click-to-dismiss. It is a
		 * frame-wide overlay entry, not part of the board page, because the board is
		 * gone from the main slot the moment the session opens.
		 */
		function OrchestratorTray() {
			var tray = React.useSyncExternalStore(trayStore.subscribe, trayStore.get, trayStore.get);
			var work = useOrchWork();
			var status = useOrchStatus();
			var geomState = React.useState(null);
			var geom = geomState[0], setGeom = geomState[1];

			// Measure the hole: the centre column's box, re-read whenever it or the
			// window changes size (a rightbar drag moves it without resizing the
			// window, so a resize listener alone leaves the dim out of register).
			React.useEffect(function () {
				if (!tray.open) return undefined;
				function measure() {
					var col = findCenterCol();
					var layer = document.querySelector("[data-shell-overlay]");
					var host = layer && layer.parentElement ? layer.parentElement : document.body;
					var box = host.getBoundingClientRect();
					var rect = columnBox(col);
					if (rect) {
						// offset* is frame-relative; the dim is viewport-anchored.
						rect = { left: rect.left + box.left, top: rect.top + box.top, right: rect.right + box.left, bottom: rect.bottom + box.top };
					}
					var next = rect
						? { left: Math.round(rect.left), top: Math.round(rect.top), right: Math.round(rect.right), bottom: Math.round(rect.bottom), w: Math.round(box.width), h: Math.round(box.height) }
						: { left: 0, top: 0, right: 0, bottom: 0, w: Math.round(box.width), h: Math.round(box.height), none: true };
					setGeom(function (prev) {
						if (prev && prev.left === next.left && prev.top === next.top && prev.right === next.right && prev.bottom === next.bottom && prev.w === next.w && prev.h === next.h) return prev;
						return next;
					});
				}
				measure();
				var col = findCenterCol();
				var observer = typeof ResizeObserver === "function" && col ? new ResizeObserver(measure) : null;
				if (observer) observer.observe(col);
				window.addEventListener("resize", measure);
				return function () {
					if (observer) observer.disconnect();
					window.removeEventListener("resize", measure);
				};
			}, [tray.open]);

			// The tray pulls down: one animation on the column it opens over, added
			// and taken off from here because the column belongs to the shell.
			React.useEffect(function () {
				if (!tray.open) return undefined;
				var col = findCenterCol();
				if (!col) return undefined;
				col.classList.add("kb-tray-drop");
				var timer = setTimeout(function () { col.classList.remove("kb-tray-drop"); }, 400);
				return function () { clearTimeout(timer); col.classList.remove("kb-tray-drop"); };
			}, [tray.open]);

			// Esc closes it, like any other floating layer.
			React.useEffect(function () {
				if (!tray.open) return undefined;
				function onKey(ev) {
					if (ev.key !== "Escape") return;
					ev.preventDefault();
					ev.stopPropagation();
					closeTray(true);
				}
				document.addEventListener("keydown", onKey, true);
				return function () { document.removeEventListener("keydown", onKey, true); };
			}, [tray.open]);

			// It also closes by itself when the session it frames stops being what
			// the centre shows: another panel was picked, or another session opened.
			React.useEffect(function () {
				if (!tray.open) return undefined;
				function check() {
					try {
						var info = layoutRef && layoutRef.panelInfo && typeof layoutRef.panelInfo.getSnapshot === "function" ? layoutRef.panelInfo.getSnapshot() : null;
						if (info && info.activePanelId !== null) { closeTray(false); return; }
					} catch (error) { /* a layout without panelInfo simply never auto-closes */ }
					var main = orchStore.isMainSession(tray.sessionId);
					if (main === false) closeTray(false);
				}
				var stopList = orchStore.watchList(check);
				var stopPanel = null;
				try {
					if (layoutRef && layoutRef.panelInfo && typeof layoutRef.panelInfo.subscribe === "function") stopPanel = layoutRef.panelInfo.subscribe(check);
				} catch (error) { stopPanel = null; }
				return function () {
					stopList();
					if (stopPanel) stopPanel();
				};
			}, [tray.open, tray.sessionId]);

			if (!tray.open) return null;
			var rect = geom && !geom.none ? geom : null;
			var strips = trayStrips(rect, geom ? geom.w : 0, geom ? geom.h : 0);
			var pill = trayPillPos(rect, geom ? geom.w : 0);
			var compact = pillCompact(rect ? rect.right - rect.left : 0);
			var kids = [];
			if (strips === null) {
				kids.push(h("div", { key: "all", className: "kb-tray-dim", style: { left: 0, top: 0, right: 0, bottom: 0 }, onClick: function () { closeTray(true); } }));
			} else {
				for (var i = 0; i < strips.length; i++) {
					var s = strips[i];
					kids.push(h("div", {
						key: "dim" + i,
						className: "kb-tray-dim",
						style: { left: s.left + "px", top: s.top + "px", width: s.width + "px", height: s.height + "px" },
						onClick: function () { closeTray(true); }
					}));
				}
			}
			kids.push(h("div", {
				key: "pill",
				className: "kb-tray-pill",
				style: pill ? { top: pill.top + "px", right: pill.right + "px" } : undefined,
				role: "toolbar",
				"aria-label": "Orchestrator tray"
			},
				h("span", { className: "kb-tray-dot" + (work.working ? " active" : ""), "aria-hidden": "true" }),
				// A narrow tray keeps its icons and loses the word: the controls are
				// the point of the pill, the label is not. The word also carries the
				// pause, because the board header no longer shows a paused chip.
				compact ? null : h("span", { className: "kb-tray-name" + (work.paused ? " warn" : ""), children: work.paused ? "Orchestrator paused" : "Orchestrator" }),
				status.text ? h("span", { className: "kb-tray-status", children: status.text }) : null,
				h(OrchestratorActions, { className: "kb-tray-actions", inTray: true }),
				h("button", {
					type: "button",
					className: "kb-tray-x",
					title: "Close the orchestrator tray and go back to the board",
					"aria-label": "Close the orchestrator tray",
					onClick: function () { closeTray(true); },
					children: "✕"
				})
			));
			return h(React.Fragment, null, kids);
		}

		function fmtUsd(value) {
			if (value === null || value === undefined) return "unpriced";
			return "$" + Number(value).toFixed(value > 0 && value < 0.01 ? 4 : 2);
		}

		function fmtTokens(value) {
			var n = Number(value || 0);
			if (!isFinite(n)) return "0";
			if (Math.abs(n) >= 1000000) return (n / 1000000).toFixed(n >= 10000000 ? 0 : 1).replace(/\.0$/, "") + "m";
			if (Math.abs(n) >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1).replace(/\.0$/, "") + "k";
			return String(Math.round(n));
		}

		function fmtCost(value, unpriced) {
			if (unpriced) return "$0.00";
			if (value === null || value === undefined) return "$0.00";
			return fmtUsd(value);
		}

		function fmtDur(ms) {
			if (ms === null || ms === undefined) return "—";
			var s = Math.round(ms / 1000);
			if (s < 60) return s + "s";
			var m = Math.floor(s / 60);
			if (m < 60) return m + "m " + (s % 60) + "s";
			var hours = Math.floor(m / 60);
				if (hours < 24) return hours + "h " + (m % 60) + "m";
				// A day or more: hours stay for the first day ("1d2h"), then only
				// whole days ("3d") - minutes stop being information at that scale.
				var days = Math.floor(hours / 24);
				if (days >= 2) return days + "d";
				return hours % 24 === 0 ? days + "d" : days + "d" + (hours % 24) + "h";
		}

		function fmtTime(iso) {
			if (!iso) return "—";
			try {
				return new Date(iso).toLocaleString();
			} catch (e) {
				return iso;
			}
		}

		function ago(iso) {
			if (!iso) return "—";
			var ms = Date.now() - new Date(iso).getTime();
			if (!isFinite(ms) || ms < 0) return "—";
			return fmtDur(ms) + " ago";
		}

		function download(name, mime, text) {
			var blob = new Blob([text], { type: mime || "text/plain" });
			var url = URL.createObjectURL(blob);
			var a = document.createElement("a");
			a.href = url;
			a.download = name;
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
			setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
		}

var CSS =
		".kb-root{height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);font:400 14px/22px var(--dsw-font-family,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif)}"
		+ ".kb-bar{display:flex;align-items:center;gap:10px;padding:12px 18px;border-bottom:.5px solid var(--dsw-alias-border-l1,#e4e4e4);flex:none;flex-wrap:wrap}"
		+ ".kb-title{font:500 16px/22px var(--dsw-font-family,sans-serif);margin:0 8px 0 0}"
		+ ".kb-sub{color:var(--dsw-alias-label-tertiary,#888);font-size:12px;line-height:18px}"
		+ ".kb-spacer{flex:1}"
		+ ".kb-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;height:36px;padding:0 14px;border:0.5px solid var(--dsw-alias-border-l3,#d0d0d0);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#111);font:500 14px/22px var(--dsw-font-family,sans-serif);cursor:pointer;white-space:nowrap}"
		+ ".kb-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,#f2f2f2)}"
		+ ".kb-btn:active:not(:disabled){background:var(--dsw-alias-interactive-bg-active,#e8e8e8)}"
		+ ".kb-btn:disabled{opacity:.4;cursor:default}"
		+ ".kb-btn.sm{height:28px;padding:0 10px;font:500 12px/18px var(--dsw-font-family,sans-serif);border-radius:var(--dsw-radius-sm,8px)}"
		+ ".kb-btn.primary{background:var(--dsw-alias-button-primary-fill,#111);color:var(--dsw-alias-label-primary-foreground,#fff);border-color:transparent}"
		+ ".kb-btn.primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover,#000)}"
		+ ".kb-btn.danger{color:#b42318}"
		+ ".kb-chip{display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,#d8d8d8);font:500 11px/16px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555);white-space:nowrap}"
		+ ".kb-chip.on{background:var(--dsw-alias-bg-layer-2,#eef1f5);border-color:transparent;color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-chip.warn{background:#fff4e5;border-color:#f0c987;color:#8a5300}"
		+ ".kb-chip.err{background:#fdecea;border-color:#f3b3ac;color:#9b1c1c}"
		+ ".kb-chip.ok{background:#e8f6ec;border-color:#a8d8b5;color:#1d6b32}"
		// KAN-72: the Working-cap pill in the page header, and the queue list the
		// dialog shows. Full reads as a warning because that is when a drag is
		// about to queue rather than start.
		+ ".kb-wip{display:inline-flex;align-items:center;gap:5px;height:32px;padding:0 11px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l4,#d9d9d9);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:600 12px/16px ui-monospace,monospace;cursor:pointer}"
		+ ".kb-wip:hover{border-color:var(--dsw-alias-state-business-primary,#3b82f6)}"
		+ ".kb-wip.full{background:#fff4e5;border-color:#f0c987;color:#8a5300}"
		+ ".kb-wip-queue{list-style:none;margin:6px 0 0;padding:0;display:flex;flex-direction:column;gap:4px}"
		+ ".kb-wip-queue li{display:flex;gap:8px;align-items:baseline;font:400 13px/20px var(--dsw-font-family,sans-serif)}"
		+ ".kb-wip-pos{font:600 11px/16px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888);min-width:18px}"
		+ ".kb-body{flex:1;min-height:0;overflow:auto;padding:14px 18px 28px}"
		+ ".kb-cols{display:grid;grid-template-columns:repeat(3,minmax(210px,1fr));gap:12px;align-items:start;min-width:700px}"
		+ ".kb-col{border:.5px solid var(--dsw-alias-border-l1,#e4e4e4);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,#f7f8fa);min-height:120px;display:flex;flex-direction:column;max-height:calc(100vh - 190px)}"
		+ ".kb-colhead{display:flex;align-items:center;gap:8px;padding:9px 11px 7px;font:600 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555);position:sticky;top:0;z-index:1;background:inherit;border-radius:var(--dsw-radius-md,12px) var(--dsw-radius-md,12px) 0 0}"
		+ ".kb-count{margin-left:auto;font:500 11px/16px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-list{display:flex;flex-direction:column;gap:7px;padding:0 8px 9px}"
		+ ".kb-card{border:.5px solid var(--dsw-alias-border-l1,#ddd);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base,#fff);padding:8px 9px;cursor:pointer;display:flex;flex-direction:column;gap:5px}"
		+ ".kb-card:hover{border-color:var(--dsw-alias-label-tertiary,#999)}"
		+ ".kb-card.dragging{opacity:.4}.kb-drop-line{position:relative;height:0;margin-top:-8px;pointer-events:none;z-index:3}.kb-drop-line::before{content:'';position:absolute;left:2px;right:2px;top:-2px;height:4px;border-radius:2px;background:var(--dsw-alias-state-business-primary,#2563eb);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-state-business-primary,#2563eb) 22%,transparent)}"
		+ ".kb-col.drop-target{border-color:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 45%,var(--dsw-alias-border-l1,#ddd));background:color-mix(in srgb,var(--dsw-alias-state-business-primary,#3b82f6) 3%,var(--dsw-alias-bg-layer-2,#f7f8fa))}"
		+ ".kb-key{font:600 11px/15px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-cardtitle{font:600 13px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-primary,#111);overflow:hidden;text-overflow:ellipsis;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}"
		+ ".kb-meta{display:flex;flex-wrap:wrap;gap:5px;align-items:center;font:500 11px/15px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-grouphead{margin:12px 0 6px;font:600 11px/16px var(--dsw-font-family,sans-serif);text-transform:uppercase;letter-spacing:.05em;color:var(--dsw-alias-label-tertiary,#777)}"
		+ ".kb-now{max-width:1100px}"
		+ ".kb-detail{max-width:1180px;display:flex;flex-direction:column;gap:14px}"
		+ ".kb-panel{border:.5px solid var(--dsw-alias-border-l1,#e4e4e4);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-base,#fff);padding:12px 14px}"
		+ ".kb-panel h3{margin:0 0 8px;font:600 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555);text-transform:uppercase;letter-spacing:.04em}"
		// KAN-57: the Plan panel. It sits under the Body and is the thing a parked
		// ticket is waiting on, so while it waits it wears the same attention red
		// the cards and banners already use, with a slow glow to catch the eye.
		+ ".kb-plan-steps{margin:4px 0 0;padding-left:20px;font:400 12px/19px var(--dsw-font-family,sans-serif)}"
		+ ".kb-plan-steps li{margin:0 0 3px}"
		// Two classes on purpose: a later `.kb-panel` rule restates border-color,
		// so a single-class `.kb-plan-await` would lose to it and the panel would
		// glow with a grey edge.
		+ ".kb-panel.kb-plan-await{border-color:color-mix(in srgb,#b91c1c 55%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#b91c1c 4%,var(--dsw-alias-bg-base,#fff));animation:kb-plan-glow 2.6s ease-in-out infinite}"
		+ ".kb-plan-await h3{color:#b91c1c}"
		+ ".kb-plan-actions{display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:12px;padding-top:11px;border-top:.5px solid var(--dsw-alias-border-l2,#e2e6ea)}"
		+ ".kb-plan-await .kb-plan-actions{border-top-color:color-mix(in srgb,#b91c1c 22%,var(--dsw-alias-border-l2,#e2e6ea))}"
		+ ".kb-row{display:flex;gap:10px;align-items:center;flex-wrap:wrap}"
		+ ".kb-kv{display:grid;grid-template-columns:130px 1fr;gap:3px 10px;font-size:12px;line-height:18px}"
		+ ".kb-kv b{font-weight:500;color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-input,.kb-select{box-sizing:border-box;height:32px;border:.5px solid var(--dsw-alias-border-l4,#d9d9d9);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:400 14px/22px var(--dsw-font-family,sans-serif);padding:0 10px;outline:none}"
		+ ".kb-textarea{box-sizing:border-box;border:.5px solid var(--dsw-alias-border-l4,#d9d9d9);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#111);font:400 14px/22px var(--dsw-font-family,sans-serif);padding:8px 10px;outline:none;min-height:80px;resize:vertical;width:100%}"
		+ ".kb-input::placeholder,.kb-select::placeholder,.kb-textarea::placeholder{color:var(--dsw-alias-label-dimmed,#999)}"
		+ ".kb-input:focus,.kb-select:focus,.kb-textarea:focus{border-color:var(--dsw-alias-state-business-primary,#3b82f6)}"
		+ ".kb-form{display:flex;flex-direction:column;gap:11px;max-width:640px}"
		+ ".kb-label{font:500 11px/16px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-hint{font:400 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-err{font:400 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-error,#9b1c1c)}"
		// KAN-77: the New-ticket workspace combobox — a text field with the filtered
		// registry list floating under it. The list is absolutely positioned inside
		// the wrapper so it never reflows the form, and it sits above the rows below
		// it (the modal backdrop is z-index 1000, so anything here stays well under
		// it; 20 only has to beat the sibling form blocks).
		+ ".kb-combo-wrap{position:relative;display:block}"
		+ ".kb-combo-input{width:100%}"
		+ ".kb-combo-list{position:absolute;left:0;top:calc(100% + 4px);z-index:20;box-sizing:border-box;width:100%;max-height:216px;overflow-y:auto;padding:4px;border:.5px solid var(--dsw-alias-border-l3,#d0d0d0);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:0 10px 26px rgba(15,23,42,.16)}"
		+ ".kb-combo-item{padding:5px 8px;border-radius:var(--dsw-radius-sm,8px);font:400 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-primary,#111);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer}"
		+ ".kb-combo-item.on{background:var(--dsw-alias-bg-layer-2,#f1f4f8)}"
		+ ".kb-table{width:100%;border-collapse:collapse;font-size:12px;line-height:18px}"
		+ ".kb-table th{text-align:left;font:600 10px/14px var(--dsw-font-family,sans-serif);text-transform:uppercase;letter-spacing:.04em;color:var(--dsw-alias-label-tertiary,#888);padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1,#e4e4e4)}"
		+ ".kb-table td{padding:4px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1,#f0f0f0);vertical-align:top}"
		+ ".kb-tabs{display:flex;gap:4px;border-bottom:.5px solid var(--dsw-alias-border-l1,#e4e4e4);margin-bottom:10px;flex-wrap:wrap}"
		+ ".kb-tab{background:0 0;border:none;border-bottom:2px solid transparent;padding:6px 10px;font:500 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888);cursor:pointer}"
		+ ".kb-tab.on{color:var(--dsw-alias-label-primary,#111);border-bottom-color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-gantt{overflow:auto;border:.5px solid var(--dsw-alias-border-l1,#eee);border-radius:var(--dsw-radius-md,12px)}"
		+ ".kb-grow{display:grid;grid-template-columns:260px 1fr;align-items:center;min-height:24px;border-bottom:.5px solid #f2f2f2}"
		+ ".kb-glabel{padding:2px 8px;font:400 11px/16px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
		+ ".kb-gtrack{position:relative;height:22px;margin-right:8px;background:repeating-linear-gradient(90deg,#fafafa,#fafafa 24px,#f2f2f2 25px)}"
		+ ".kb-gbar{position:absolute;top:3px;height:16px;border-radius:var(--dsw-radius-xs,4px);background:#7c9cc4;min-width:2px}"
		+ ".kb-gbar.agent{background:#4f7fae}.kb-gbar.judge{background:#8a6fb0}.kb-gbar.tool{background:#6aa87b}.kb-gbar.wait{background:repeating-linear-gradient(45deg,#bbb,#bbb 3px,#e8e8e8 3px,#e8e8e8 6px)}"
		+ ".kb-gbar.failed{background:#c05b4d}.kb-gbar.abandoned{background:#999}"
		+ ".kb-empty{padding:18px;text-align:center;color:var(--dsw-alias-label-tertiary,#999);font-size:12px;line-height:18px}"
		+ ".kb-open-error{margin-left:8px;color:#9b1c1c;font:500 12px/18px var(--dsw-font-family,sans-serif)}"
		+ ".kb-banner-line{padding:8px 12px;border-radius:var(--dsw-radius-md,12px);font-size:13px;line-height:20px;margin-bottom:10px;border:.5px solid transparent}"
		+ ".kb-banner-line.err{background:#fdecea;border-color:#f3b3ac;color:#9b1c1c}.kb-banner-line.run{background:#eaf2ff;border-color:#b9d0f5;color:#1d4f9b}.kb-banner-line.ok{background:#e8f6ec;border-color:#a8d8b5;color:#1d6b32}"
		+ ".kb-notice{padding:7px 10px;border-radius:var(--dsw-radius-md,12px);background:#fff7e6;border:.5px solid #f0d39a;color:#7a5200;font-size:12px;line-height:18px;margin-bottom:10px}"
		+ ".kb-answers{display:flex;flex-direction:column;gap:6px}"
		+ ".kb-answerrow{display:flex;gap:8px;align-items:flex-start}"
		+ ".kb-q{flex:1;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-spin{display:inline-block;width:12px;height:12px;border:2px solid #ccc;border-top-color:#555;border-radius:50%;animation:kb-spin .8s linear infinite}"
		+ "@keyframes kb-spin{to{transform:rotate(360deg)}}"
		+ ".kb-root{background:radial-gradient(900px 440px at 6% -8%,color-mix(in srgb,#3b82f6 6%,transparent),transparent 60%),radial-gradient(760px 380px at 100% 0%,color-mix(in srgb,#8b5cf6 5%,transparent),transparent 58%),var(--dsw-alias-bg-base,#fff)}"
		// KAN-73 round 3: the header is one tidy line. The title keeps its own
		// space (flex:0 0 auto — it is never squeezed under the buttons, which is
		// how "Work" ended up painted behind Board), the controls right-align as a
		// block, and when they run out of room the whole block drops to its own line
		// instead of colliding with the title.
		+ ".kb-pagehead{display:flex;align-items:center;gap:10px 16px;padding:24px clamp(20px,4vw,48px) 0;flex-wrap:wrap}"
		+ ".kb-pagehead-main{flex:0 0 auto;min-width:0;display:flex;align-items:baseline;gap:10px}"
		+ ".kb-title{margin:0;white-space:nowrap;font:600 20px/28px var(--dsw-font-family,sans-serif);letter-spacing:-.015em}"
		+ ".kb-sub{margin-top:3px;color:var(--dsw-alias-label-tertiary,#888);font-size:12px;line-height:18px}"
		+ ".kb-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;justify-content:flex-end;margin-left:auto}"
		// The tail travels as one unit, so a narrow window never leaves a lone black
		// button stranded on a line of its own.
		+ ".kb-actions-tail{display:inline-flex;align-items:center;gap:8px}"
		// Quieter second-tier controls: the row needs a hierarchy, and right now
		// eight black-bordered pills all shout at the same volume. Same height as
		// their louder neighbours — a mixed-height row is what makes a header look
		// accidental.
		+ ".kb-btn.ghost{border-color:transparent;background:transparent;color:var(--dsw-alias-label-secondary,#555);font-size:13px}"
		+ ".kb-btn.ghost:hover{border-color:var(--dsw-alias-border-l3,#d0d0d0);background:var(--dsw-alias-interactive-bg-hover,#f2f2f2);color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-viewseg{height:36px;padding:3px;align-self:center}"
		+ ".kb-viewseg .kb-seg-tab{height:30px;padding:0 14px;font:500 13px/22px var(--dsw-font-family,sans-serif)}"
		+ ".kb-viewseg .kb-seg-indicator{top:3px;left:3px;height:calc(100% - 6px);width:calc((100% - 6px - 2px * (var(--dsh-segment-count) - 1)) / var(--dsh-segment-count))}"
		// KAN-68: the Work page flow ribbon. One row per stage, the same 4px
		// segment language as a ticket's kb-steps strip, with the stage name
		// floating under it. `flex:1 1 100%` puts it on its own line of the
		// wrapping page header, so it spans exactly the width of the columns.
		+ ".kb-flow{display:flex;align-items:flex-start;gap:4px;flex:1 1 100%;min-width:0;margin:11px 0 13px}"
		+ ".kb-flow-seg{--kb-flow-color:#64748b;flex:1 1 0;min-width:0;display:flex;flex-direction:column;gap:4px}"
		+ ".kb-flow-bar{height:4px;border-radius:999px;background:linear-gradient(90deg,color-mix(in srgb,var(--kb-flow-color) 35%,transparent),var(--kb-flow-color) 42%,color-mix(in srgb,var(--kb-flow-color) 62%,transparent));box-shadow:0 2px 7px -2px color-mix(in srgb,var(--kb-flow-color) 60%,transparent)}"
		+ ".kb-flow-label{font:600 10px/13px var(--dsw-font-family,sans-serif);letter-spacing:.09em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#888);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		+ ".kb-flow-label::before{content:'';display:inline-block;width:4px;height:4px;border-radius:50%;background:var(--kb-flow-color);margin-right:5px;vertical-align:middle}"
		+ ".kb-flow-seg-plan{--kb-flow-color:#2563eb}.kb-flow-seg-implement{--kb-flow-color:#0d9488}.kb-flow-seg-review{--kb-flow-color:#db2777}.kb-flow-seg-verify{--kb-flow-color:#7c3aed}.kb-flow-seg-closed{--kb-flow-color:#15803d}"
		+ ".kb-kpi{position:relative;overflow:hidden;padding:10px 12px;border:1px solid color-mix(in srgb,var(--kb-accent) 22%,var(--dsw-alias-border-l2,#e5e7eb));border-radius:var(--dsw-radius-md,12px);background:linear-gradient(135deg,color-mix(in srgb,var(--kb-accent) 8%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-kpi::after{content:'';position:absolute;right:-16px;top:-22px;width:68px;height:68px;border-radius:50%;background:radial-gradient(circle,color-mix(in srgb,var(--kb-accent) 16%,transparent),transparent 70%)}"
		+ ".kb-kpi-value{font:600 22px/26px var(--dsw-font-family,sans-serif);font-variant-numeric:tabular-nums;color:var(--kb-accent)}"
		+ ".kb-kpi-label{margin-top:1px;font:600 11px/15px var(--dsw-font-family,sans-serif);letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-tone-idle{--kb-accent:#64748b}.kb-tone-run{--kb-accent:#2563eb}.kb-tone-warn{--kb-accent:#b45309}.kb-tone-err{--kb-accent:#b91c1c}.kb-tone-ok{--kb-accent:#15803d}.kb-tone-violet{--kb-accent:#7c3aed}"
		+ ".kb-body{padding:0 clamp(20px,4vw,48px) 48px}"
		+ ".kb-cols{grid-template-columns:repeat(3,minmax(250px,1fr));gap:14px;min-width:780px}"
		+ ".kb-col{--kb-accent:#64748b;position:relative;overflow:hidden;border:1px solid color-mix(in srgb,var(--kb-accent) 18%,var(--dsw-alias-border-l2,#e5e7eb));border-radius:var(--dsw-radius-lg,16px);background:color-mix(in srgb,var(--kb-accent) 4%,var(--dsw-alias-bg-layer-2,#f7f8fa));padding-top:3px;max-height:none}"
		+ ".kb-col::before{content:'';position:absolute;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,var(--kb-accent),color-mix(in srgb,var(--kb-accent) 35%,transparent))}"
		+ ".kb-colhead{padding:9px 12px 7px;color:var(--dsw-alias-label-secondary,#555);background:transparent;border-radius:var(--dsw-radius-md,12px) var(--dsw-radius-md,12px) 0 0}"
		+ ".kb-coldot{width:7px;height:7px;border-radius:50%;background:var(--kb-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--kb-accent) 14%,transparent);flex:none}"
		+ ".kb-collabel{font:600 11px/16px var(--dsw-font-family,sans-serif);letter-spacing:.06em;text-transform:uppercase}"
		+ ".kb-col-pinned{position:sticky;top:0;height:var(--kb-pin-h,calc(100vh - 220px));max-height:none}.kb-col-pinned .kb-list{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain}.kb-count{margin-left:auto;min-width:20px;height:18px;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--kb-accent) 11%,transparent);color:var(--kb-accent);font:600 11px/18px ui-monospace,monospace;text-align:center}"
		+ ".kb-list{gap:8px;padding:0 9px 11px}"
		+ ".kb-card{border:1px solid var(--dsw-alias-border-l2,#e2e6ea);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff);padding:9px 10px;gap:6px;transition:transform .18s ease,border-color .18s ease,box-shadow .18s ease;position:relative;overflow:hidden;flex:none}"
		+ ".kb-card:hover{transform:translateY(-2px);border-color:color-mix(in srgb,var(--kb-accent,#3b82f6) 45%,var(--dsw-alias-border-l2,#e2e6ea));box-shadow:0 8px 22px color-mix(in srgb,var(--kb-accent,#3b82f6) 13%,transparent)}"
		+ ".kb-card.active{border-color:color-mix(in srgb,#2563eb 42%,var(--dsw-alias-border-l2,#e2e6ea));background:linear-gradient(135deg,color-mix(in srgb,#2563eb 5%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff));animation:kb-glow-blue 3.2s ease-in-out infinite}"
		+ ".kb-card.active::before{content:'';position:absolute;left:0;top:0;bottom:0;width:5px;background:linear-gradient(180deg,#2563eb,#06b6d4);pointer-events:none}"
		+ ".kb-card.attention{border-color:color-mix(in srgb,#b91c1c 45%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#b91c1c 6%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-card.attention::before{content:'';position:absolute;left:0;top:0;bottom:0;width:5px;background:#b91c1c;pointer-events:none}.kb-card.active,.kb-card.attention{padding-left:15px}"
		+ ".kb-cardtop{display:flex;align-items:center;gap:7px}"
		+ ".kb-key{font:600 11px/15px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888);letter-spacing:.02em}"
		+ ".kb-statusdot{width:8px;height:8px;border-radius:50%;background:#94a3b8;flex:none}"
		+ ".kb-statusdot.active{background:#2563eb;animation:kb-pulse 1.8s ease-out infinite}"
		+ ".kb-statusdot.attention{background:#b91c1c}"
		+ ".kb-phasechip{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;border:1px solid color-mix(in srgb,var(--kb-accent,#64748b) 30%,transparent);background:color-mix(in srgb,var(--kb-accent,#64748b) 9%,transparent);color:var(--kb-accent,#475569);font:600 11px/15px var(--dsw-font-family,sans-serif);letter-spacing:.04em;text-transform:uppercase;white-space:nowrap}"
		+ ".kb-phasechip.plan{--kb-accent:#2563eb}.kb-phasechip.build{--kb-accent:#0d9488}.kb-phasechip.review{--kb-accent:#db2777}.kb-phasechip.approval{--kb-accent:#7c3aed}.kb-phasechip.done{--kb-accent:#15803d}.kb-phasechip.discarded{--kb-accent:#64748b}"
		+ ".kb-cardtitle{font:600 13px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-primary,#111);-webkit-line-clamp:2;-webkit-box-orient:vertical;display:-webkit-box;overflow:hidden}"
		+ ".kb-steps{display:flex;gap:3px;margin:1px 0 2px}"
		+ ".kb-step{--kb-step-color:#64748b;height:4px;flex:1;border-radius:3px;background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#94a3b8) 24%,transparent)}"
		+ ".kb-step-intake{--kb-step-color:#64748b}.kb-step-grill{--kb-step-color:#d97706}.kb-step-plan{--kb-step-color:#2563eb}.kb-step-implement{--kb-step-color:#0d9488}.kb-step-verify{--kb-step-color:#7c3aed}.kb-step-review{--kb-step-color:#db2777}.kb-step-closed{--kb-step-color:#15803d}"
		+ ".kb-step.done{background:var(--kb-step-color);opacity:.72}.kb-step.todo{background:color-mix(in srgb,var(--dsw-alias-label-tertiary,#94a3b8) 24%,transparent)}"
		+ ".kb-step.current{background:var(--kb-step-color);box-shadow:0 0 0 1px color-mix(in srgb,var(--kb-step-color) 45%,transparent)}"
		+ ".kb-meta{gap:5px;font:500 11px/15px var(--dsw-font-family,sans-serif);align-items:center}"
		+ ".kb-next{display:inline-flex;align-items:center;padding:0 6px;border-radius:999px;background:color-mix(in srgb,var(--kb-accent,#64748b) 9%,transparent);color:var(--kb-accent,#475569);font-weight:600;white-space:nowrap}"
		+ ".kb-next.run{--kb-accent:#2563eb}.kb-next.err{--kb-accent:#b91c1c}.kb-next.idle{--kb-accent:#64748b}"
		+ ".kb-cardfoot{display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px;margin-top:1px;min-height:20px}.kb-worktime{display:inline-flex;align-items:center;gap:4px;color:var(--dsw-alias-label-secondary,#555);font:600 11px/15px var(--dsw-font-family,sans-serif);font-variant-numeric:tabular-nums;white-space:nowrap}.kb-created{color:var(--dsw-alias-label-tertiary,#999);font:500 11px/15px var(--dsw-font-family,sans-serif);font-variant-numeric:tabular-nums;white-space:nowrap}.kb-attempt{color:var(--dsw-alias-label-secondary,#555);font-style:italic;white-space:nowrap}.kb-iconbtn.sm{width:22px;height:22px;border-radius:6px}.kb-jump{border-color:transparent;background:transparent}.kb-jump:hover{border-color:var(--dsw-alias-border-l3,#cbd2da)}"
		+ ".kb-planbtn{display:inline-flex;align-items:center;gap:4px;height:24px;padding:0 10px;border:.5px solid color-mix(in srgb,#2563eb 38%,transparent);border-radius:999px;background:color-mix(in srgb,#2563eb 8%,var(--dsw-alias-bg-base,#fff));color:#2563eb;font:600 11px/16px var(--dsw-font-family,sans-serif);cursor:pointer;white-space:nowrap}"
		+ ".kb-buildbtn{--kb-build:#0d9488;border-color:color-mix(in srgb,#0d9488 38%,transparent);background:color-mix(in srgb,#0d9488 8%,var(--dsw-alias-bg-base,#fff));color:#0d9488}.kb-buildbtn:hover{background:color-mix(in srgb,#0d9488 16%,var(--dsw-alias-bg-base,#fff))!important;border-color:#0d9488!important}.kb-planbtn:hover{background:color-mix(in srgb,#2563eb 16%,var(--dsw-alias-bg-base,#fff));border-color:#2563eb}"
		+ ".kb-empty{padding:20px 10px;border:1px dashed color-mix(in srgb,var(--kb-accent,#888) 22%,transparent);border-radius:var(--dsw-radius-md,12px);background:transparent;font-size:11px;line-height:16px}"
		+ ".kb-detail{display:grid;gap:12px 20px;max-width:1680px;grid-template-columns:minmax(0,4fr) minmax(220px,1fr);grid-template-areas:'head side' 'main side';align-items:start}.kb-detail-head{grid-area:head;display:flex;flex-direction:column;gap:12px;min-width:0}.kb-detail-main{grid-area:main;display:flex;flex-direction:column;gap:12px;min-width:0}.kb-detail-side{grid-area:side;min-width:0;position:sticky;top:0;align-self:start}.kb-side-panel{padding:12px 14px}.kb-side-list{margin:0;display:flex;flex-direction:column;gap:9px}.kb-side-row{min-width:0}.kb-side-row dt{font:600 10px/14px var(--dsw-font-family,sans-serif);letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#888)}.kb-side-row dd{margin:1px 0 0;font:400 13px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-primary,#111);overflow-wrap:anywhere}@media (max-width:900px){.kb-detail{grid-template-columns:minmax(0,1fr);grid-template-areas:'head' 'side' 'main'}.kb-detail-side{position:static}.kb-side-list{display:grid;grid-template-columns:repeat(auto-fill,minmax(160px,1fr));gap:9px 14px}}"
		+ ".kb-hero{--kb-accent:#2563eb;position:relative;overflow:hidden;border:1px solid color-mix(in srgb,var(--kb-accent) 22%,var(--dsw-alias-border-l2,#e5e7eb));border-radius:var(--dsw-radius-lg,16px);background:linear-gradient(135deg,color-mix(in srgb,var(--kb-accent) 7%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff));padding:14px 16px;box-shadow:0 10px 30px rgba(15,23,42,.04)}"
		+ ".kb-hero::before{content:'';position:absolute;left:0;right:0;top:0;height:3px;background:linear-gradient(90deg,var(--kb-accent),color-mix(in srgb,var(--kb-accent) 35%,transparent))}"
		+ ".kb-hero-backlog{--kb-accent:#64748b}.kb-hero-working{--kb-accent:#64748b}.kb-hero-discarded{--kb-accent:#64748b}.kb-hero-done{--kb-accent:#15803d}.kb-hero-attention{--kb-accent:#b91c1c}"
		+ ".kb-hero-top{display:flex;align-items:center;gap:9px;flex-wrap:wrap}"
		+ ".kb-hero-title{margin:8px 0 3px;font:500 18px/25px var(--dsw-font-family,sans-serif);letter-spacing:-.01em}"
		+ ".kb-lifecycle{display:flex;align-items:center;gap:4px;margin-top:12px;flex-wrap:wrap}"
		+ ".kb-life{display:inline-flex;align-items:center;gap:5px;color:var(--dsw-alias-label-tertiary,#999);font:500 11px/16px var(--dsw-font-family,sans-serif)}"
		+ ".kb-life.link{appearance:none;background:none;border:0;padding:0;margin:0;cursor:pointer}.kb-life.link:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}.kb-life.link:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#3b82f6)}.kb-life-sep{width:14px;height:1px;background:var(--dsw-alias-border-l2,#ddd);margin-right:1px;flex:none}"
		+ ".kb-life-dot{width:8px;height:8px;border-radius:50%;background:var(--dsw-alias-bg-layer-2,#eef1f5);border:1px solid var(--dsw-alias-border-l3,#ccc)}"
		+ ".kb-life-intake{--kb-life-color:#64748b}.kb-life-grill{--kb-life-color:#d97706}.kb-life-plan{--kb-life-color:#2563eb}.kb-life-implement{--kb-life-color:#0d9488}.kb-life-verify{--kb-life-color:#7c3aed}.kb-life-review{--kb-life-color:#db2777}.kb-life-closed{--kb-life-color:#15803d}"
		+ ".kb-life.done{color:var(--dsw-alias-label-secondary,#555)}.kb-life.done .kb-life-dot{background:var(--kb-life-color);border-color:var(--kb-life-color)}"
		+ ".kb-life.active{color:var(--kb-life-color);font-weight:600}.kb-life.active .kb-life-dot{background:var(--kb-life-color);border-color:var(--kb-life-color);animation:kb-pulse 1.8s ease-out infinite}"
		+ ".kb-tabs{gap:6px;border-bottom:none;margin:2px 0 0}"
		+ ".kb-tab{padding:5px 11px;border-radius:999px;border:1px solid transparent;color:var(--dsw-alias-label-tertiary,#888);font:500 12px/18px var(--dsw-font-family,sans-serif)}"
		+ ".kb-tab:hover{background:var(--dsw-alias-interactive-bg-hover,#f1f3f6)}"
		+ ".kb-tab.on{color:var(--dsw-alias-label-primary,#111);border-color:var(--dsw-alias-border-l2,#ddd);background:var(--dsw-alias-bg-layer-1,#fff)}"
		+ ".kb-panel{border-color:var(--dsw-alias-border-l2,#e5e7eb);border-radius:var(--dsw-radius-md,12px);padding:13px 15px}"
		+ ".kb-timeline{display:flex;flex-direction:column;gap:7px}"
		+ ".kb-tl-legend{display:flex;flex-wrap:wrap;gap:6px;margin:2px 0 6px}"
		+ ".kb-tl-key{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2,#e2e6ea);color:var(--dsw-alias-label-secondary,#555);font:600 11px/15px var(--dsw-font-family,sans-serif);background:var(--dsw-alias-bg-layer-2,#f6f7f9)}"
		+ ".kb-tl-key::before{content:'';width:7px;height:7px;border-radius:2px;background:var(--kb-tl-color)}"
		+ ".kb-tl-griller{--kb-tl-color:#d97706}.kb-tl-planner{--kb-tl-color:#2563eb}.kb-tl-implementer{--kb-tl-color:#0d9488}.kb-tl-verifier{--kb-tl-color:#7c3aed}.kb-tl-reviewer{--kb-tl-color:#db2777}.kb-tl-judge{--kb-tl-color:#8b5cf6}.kb-tl-plugin{--kb-tl-color:#64748b}"
		+ ".kb-tl-row{display:grid;grid-template-columns:180px minmax(0,1fr);align-items:center;gap:10px;min-height:30px}"
		+ ".kb-tl-label{min-width:0;display:flex;flex-direction:column;line-height:1.25}"
		+ ".kb-tl-name{font:600 11px/15px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-primary,#111);text-transform:capitalize;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
		+ ".kb-tl-detail{font:400 11px/14px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
		+ ".kb-tl-track{position:relative;height:20px;background:repeating-linear-gradient(90deg,transparent,transparent 39px,color-mix(in srgb,var(--dsw-alias-border-l2,#e2e6ea) 55%,transparent) 40px);border-radius:6px;overflow:hidden}"
		+ ".kb-tl-bar{position:absolute;top:3px;height:14px;border-radius:var(--dsw-radius-xs,4px);background:var(--kb-tl-color);display:flex;align-items:center;justify-content:flex-end;padding-right:5px;box-shadow:0 1px 2px rgba(15,23,42,.12);opacity:.92;min-width:3px;transition:filter .15s ease}"
		+ ".kb-tl-bar:hover{filter:brightness(1.08);opacity:1}"
		+ ".kb-tl-griller{--kb-tl-color:#d97706}.kb-tl-planner{--kb-tl-color:#2563eb}.kb-tl-implementer{--kb-tl-color:#0d9488}.kb-tl-verifier{--kb-tl-color:#7c3aed}.kb-tl-reviewer{--kb-tl-color:#db2777}.kb-tl-judge{--kb-tl-color:#8b5cf6}"
		+ ".kb-tl-step-0{--kb-tl-color:#0891b2}.kb-tl-step-1{--kb-tl-color:#ca8a04}.kb-tl-step-2{--kb-tl-color:#c026d3}.kb-tl-step-3{--kb-tl-color:#65a30d}.kb-tl-step-4{--kb-tl-color:#e11d48}"
		+ ".kb-tl-dur{font:600 10px/12px ui-monospace,monospace;color:#fff;white-space:nowrap;text-shadow:0 1px 1px rgba(0,0,0,.2)}"
		+ "@media (max-width:700px){.kb-tl-row{grid-template-columns:120px minmax(0,1fr)}}"
		+ ".kb-analytics{display:flex;flex-direction:column;gap:14px}"
		+ ".kb-analytics-kpis{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:9px}"
		+ ".kb-analytics-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}"
		+ ".kb-analytics-card{border-color:color-mix(in srgb,var(--kb-accent,#3b82f6) 18%,var(--dsw-alias-border-l2,#e5e7eb));background:linear-gradient(150deg,color-mix(in srgb,var(--kb-accent,#3b82f6) 5%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-analytics-card h3{display:flex;align-items:center;gap:7px;color:var(--dsw-alias-label-secondary,#555);font:600 11px/16px var(--dsw-font-family,sans-serif);letter-spacing:.08em}"
		+ ".kb-carddot{width:7px;height:7px;border-radius:2px;background:var(--kb-accent,#3b82f6);box-shadow:0 0 0 3px color-mix(in srgb,var(--kb-accent,#3b82f6) 12%,transparent)}"
		+ ".kb-analytics .kb-table th{padding:6px 8px;border-bottom:1px solid color-mix(in srgb,var(--kb-accent,#3b82f6) 16%,var(--dsw-alias-border-l1,#e8e8e8))}"
		+ ".kb-analytics .kb-table td{padding:7px 8px;border-bottom:.5px solid var(--dsw-alias-border-l1,#f0f0f0)}"
		+ ".kb-analytics .kb-table tr:hover td{background:color-mix(in srgb,var(--kb-accent,#3b82f6) 4%,transparent)}"
		+ ".kb-big-num{font:600 13px/16px ui-monospace,monospace;color:var(--kb-accent,#2563eb)}"
		+ ".kb-time{font:600 11px/15px ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#555);white-space:nowrap}"
		+ ".kb-rate{display:inline-flex;align-items:center;gap:7px;min-width:90px}"
		+ ".kb-rate-track{width:70px;height:6px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-secondary,#888) 14%,transparent);overflow:hidden}"
		+ ".kb-rate-fill{display:block;height:100%;border-radius:inherit;background:#64748b}.kb-rate-fill.good{background:#15803d}.kb-rate-fill.mid{background:#b45309}.kb-rate-fill.bad{background:#b91c1c}"
		+ "@media (max-width:800px){.kb-analytics-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.kb-analytics-grid{grid-template-columns:1fr}}"
		+ ".kb-tl-entry{display:flex;flex-direction:column;gap:5px}"
		+ ".kb-tl-row{cursor:pointer;border-radius:var(--dsw-radius-sm,8px);padding:2px 4px;margin:0 -4px;transition:background-color .15s ease}"
		+ ".kb-tl-row:hover,.kb-tl-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover,#f4f6f8);outline:none}"
		+ ".kb-tl-expand{margin:2px 0 4px 190px;padding:8px 10px;border:1px solid var(--dsw-alias-border-l2,#e2e6ea);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-2,#f7f8fa)}"
		+ ".kb-tl-meta{display:flex;flex-wrap:wrap;gap:4px 12px;color:var(--dsw-alias-label-tertiary,#888);font:400 11px/16px var(--dsw-font-family,sans-serif);margin-bottom:6px}"
		+ ".kb-tl-meta b{font-weight:600;color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-tl-artifact+.kb-tl-artifact{margin-top:6px}"
		+ ".kb-tl-artifact-title{font:600 10px/14px ui-monospace,monospace;letter-spacing:.05em;text-transform:uppercase;color:var(--dsw-alias-label-tertiary,#888);margin-bottom:3px}"
		+ ".kb-tl-events{margin-top:8px;border-top:.5px solid var(--dsw-alias-border-l1,#e8e8e8);padding-top:7px}"
		+ ".kb-tl-event{padding:5px 0;border-top:.5px dashed var(--dsw-alias-border-l1,#ececec)}"
		+ ".kb-tl-event:first-of-type{border-top:none}"
		+ ".kb-tl-event-head{display:flex;align-items:center;flex-wrap:wrap;gap:5px 9px;font:400 11px/15px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-tl-event-head b{font:600 11px/15px ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-tl-event-time,.kb-tl-event-phase{font:400 10px/14px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-tl-event-actor{margin-left:auto;font:400 11px/15px var(--dsw-font-family,sans-serif);text-transform:uppercase;letter-spacing:.04em}"
		+ ".kb-tl-event-payload{margin:3px 0 0;max-height:150px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-1,#fff);border:.5px solid var(--dsw-alias-border-l1,#ececec);border-radius:var(--dsw-radius-sm,8px);padding:5px 7px;font:400 11px/15px ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#444)}"
		+ ".kb-tl-artifact-body{margin:0;max-height:220px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:var(--dsw-alias-bg-layer-1,#fff);border:.5px solid var(--dsw-alias-border-l1,#e8e8e8);border-radius:var(--dsw-radius-sm,8px);padding:7px 9px;font:400 11px/16px ui-monospace,monospace;color:var(--dsw-alias-label-primary,#222)}"
		+ "@media (max-width:700px){.kb-tl-expand{margin-left:0}}"
		+ ".kb-nav-icon-wrap{position:relative;display:inline-flex;align-items:center;flex:none}"
		+ ".kb-nav-badges{position:absolute;left:calc(100% + 58px);top:50%;transform:translateY(-50%);display:inline-flex;align-items:center;gap:2px;white-space:nowrap;z-index:2}"
		+ ".kb-nav-badge{display:inline-flex;align-items:center;justify-content:center;height:14px;min-width:14px;padding:0 6px;border-radius:999px;border:1px solid;box-sizing:border-box;font:600 9px/12px ui-monospace,monospace;font-variant-numeric:tabular-nums;white-space:nowrap;letter-spacing:-.02em}"
		+ ".kb-nav-badge.run{color:#1d4ed8;background:rgba(37,99,235,.12);border-color:rgba(37,99,235,.38)}"
		+ ".kb-nav-badge.attn{color:#b91c1c;background:rgba(185,28,28,.12);border-color:rgba(185,28,28,.35)}"
		+ "@media (prefers-color-scheme:dark){.kb-nav-badge.run{color:#93c5fd;background:rgba(37,99,235,.22);border-color:rgba(96,165,250,.45)}.kb-nav-badge.attn{color:#fca5a5;background:rgba(185,28,28,.22);border-color:rgba(248,113,113,.42)}}"
		+ ".kb-iconbtn{display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:1px solid var(--dsw-alias-border-l3,#cbd2da);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,#f4f6f8);color:var(--dsw-alias-label-secondary,#555);cursor:pointer;padding:0;flex:none}"
		+ ".kb-iconbtn:hover{color:var(--dsw-alias-label-primary,#111);background:var(--dsw-alias-interactive-bg-hover,#f2f4f7)}"
		+ ".kb-edit-lock{display:inline-flex}"
		+ ".kb-iconbtn:disabled{opacity:.45;cursor:not-allowed}"
		+ ".kb-iconbtn:disabled:hover{color:var(--dsw-alias-label-secondary,#555);background:var(--dsw-alias-bg-layer-2,#f4f6f8)}"
		+ ".kb-panelhead{display:flex;align-items:center;justify-content:space-between;gap:8px}"
		+ ".kb-modal-backdrop{position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px;background:var(--dsw-alias-bg-mask-1,rgba(15,23,42,.34));backdrop-filter:var(--dsw-mask-blur,none)}"
		+ ".kb-modal{box-sizing:border-box;width:min(640px,100%);max-height:82vh;overflow:auto;background:var(--dsw-alias-bg-layer-2,#f7f8fa);border:0;border-radius:var(--dsw-radius-panel,28px);padding:24px;box-shadow:var(--dsw-elevation-prominent,0 24px 70px rgba(15,23,42,.28))}"
		+ ".kb-modal-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:16px}"
		+ ".kb-modal-title{margin:0;font:500 16px/24px var(--dsw-font-family,sans-serif);letter-spacing:-.01em;color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-modal .kb-form{gap:12px}"
		+ ".kb-modal .kb-textarea{min-height:120px}"
		+ ".kb-modal .kb-row{margin-top:2px}"
		+ "@media (max-width:700px){.kb-modal-backdrop{padding:10px}.kb-modal{padding:14px}}"
		+ ".kb-routing{margin:0 clamp(20px,4vw,48px) 12px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1,#e8ebef);border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-bg-layer-1,#fff)}"
		+ ".kb-routing-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:8px}"
		+ ".kb-routing-title{font:600 11px/16px var(--dsw-font-family,sans-serif);letter-spacing:.06em;text-transform:uppercase;color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-routing-sub{margin:0 0 9px;color:var(--dsw-alias-label-tertiary,#888);font-size:11px;line-height:16px}"
		+ ".kb-routing-grid{display:grid;grid-template-columns:repeat(6,minmax(0,1fr));gap:7px}"
		+ ".kb-route{--kb-route-color:#64748b;position:relative;overflow:hidden;border:1px solid color-mix(in srgb,var(--kb-route-color) 22%,var(--dsw-alias-border-l2,#e2e6ea));border-radius:var(--dsw-radius-md,12px);background:linear-gradient(150deg,color-mix(in srgb,var(--kb-route-color) 6%,var(--dsw-alias-bg-layer-1,#fff)),var(--dsw-alias-bg-layer-1,#fff));padding:7px 8px;min-width:0}"
		+ ".kb-route::before{content:'';position:absolute;left:0;top:0;bottom:0;width:3px;background:var(--kb-route-color)}"
		+ ".kb-route-orchestrator{--kb-route-color:#8b5cf6}.kb-route-griller{--kb-route-color:#d97706}.kb-route-planner{--kb-route-color:#2563eb}.kb-route-implementer{--kb-route-color:#0d9488}.kb-route-verifier{--kb-route-color:#7c3aed}.kb-route-reviewer{--kb-route-color:#db2777}"
		+ ".kb-route-top{display:flex;align-items:baseline;justify-content:space-between;gap:4px}"
		+ ".kb-route-task{font:600 11px/15px var(--dsw-font-family,sans-serif);color:var(--kb-route-color)}"
		+ ".kb-route-role{font:400 10px/13px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#999);text-transform:lowercase}"
		+ ".kb-route-model{margin-top:3px;display:flex;flex-direction:column;line-height:1.2;min-width:0}"
		+ ".kb-route-model b{font:600 11px/14px ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#555);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		+ ".kb-route-model span{font:400 11px/14px ui-monospace,monospace;color:var(--dsw-alias-label-primary,#222);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		+ ".kb-route-meta{display:flex;flex-wrap:wrap;gap:3px 6px;margin-top:3px;font:400 10px/13px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-route-default{color:var(--kb-route-color);font-weight:600}"
		+ ".kb-modal-actions{display:flex;align-items:center;gap:6px}"
		+ ".kb-route-rows{display:flex;flex-direction:column;border:1px solid var(--dsw-alias-border-l1,#e8ebef);border-radius:var(--dsw-radius-md,12px);overflow:hidden}"
		+ ".kb-route-row{display:grid;grid-template-columns:minmax(120px,150px) minmax(0,1fr) minmax(120px,170px);align-items:center;gap:10px;padding:8px 10px;border-top:1px solid var(--dsw-alias-border-l1,#eef1f4);border-left:3px solid var(--kb-route-color);background:var(--dsw-alias-bg-layer-1,#fff)}"
		+ ".kb-route-row:first-child{border-top:0}"
		+ ".kb-route-edit{grid-template-columns:minmax(100px,135px) minmax(0,1fr) minmax(110px,150px);background:color-mix(in srgb,var(--kb-route-color) 3%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-route-picker{width:100%;min-width:0}"
		+ ".kb-route-effort-picker{width:100%;min-width:0;font:400 12px/18px var(--dsw-font-family,sans-serif)}"
		+ ".kb-route-label{display:flex;flex-direction:column;min-width:0}"
		+ ".kb-route-label b{font:600 11px/15px var(--dsw-font-family,sans-serif);color:var(--kb-route-color)}"
		+ ".kb-route-label span{font:400 10px/13px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#999)}"
		+ ".kb-route-value{display:flex;flex-direction:column;min-width:0;line-height:1.25}"
		+ ".kb-route-value b{font:600 11px/14px ui-monospace,monospace;color:var(--dsw-alias-label-secondary,#555);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		+ ".kb-route-value span{font:400 11px/14px ui-monospace,monospace;color:var(--dsw-alias-label-primary,#222);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
		+ ".kb-route-effort{display:flex;flex-direction:column;align-items:flex-end;gap:1px;font:400 10px/13px var(--dsw-font-family,sans-serif);text-align:right;color:var(--dsw-alias-label-tertiary,#888)}"
		+ ".kb-routing-editfoot{display:flex;align-items:center;gap:8px;margin-top:10px}"
		+ ".kb-routing-editfoot .kb-err{flex:1}"
		+ "@media (max-width:560px){.kb-route-row,.kb-route-edit{grid-template-columns:100px minmax(0,1fr);gap:6px}.kb-route-edit{grid-template-columns:88px minmax(0,1fr) minmax(84px,104px)}.kb-route-effort{align-items:flex-start;text-align:left}.kb-route-effort-picker{height:28px;font:400 11px/16px var(--dsw-font-family,sans-serif)}}"
		+ ".kb-modal .kb-routing{margin:0;padding:0;border:0;background:transparent}"
		+ ".kb-modal .kb-routing-grid{grid-template-columns:repeat(3,minmax(0,1fr))}"
		+ "@media (max-width:520px){.kb-modal .kb-routing-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}"
		+ "@media (max-width:1100px){.kb-routing-grid{grid-template-columns:repeat(3,minmax(0,1fr))}}"
		+ "@media (max-width:650px){.kb-routing{margin-left:12px;margin-right:12px}.kb-routing-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}"
		+ ".kb-seg{position:relative;display:inline-grid;grid-auto-flow:column;grid-auto-columns:1fr;gap:2px;padding:4px;border-radius:var(--dsw-radius-md,12px);background:var(--dsw-alias-interactive-bg-hover,#f2f2f2)}"
		+ ".kb-seg-indicator{position:absolute;top:4px;left:4px;width:calc((100% - 8px - 2px * (var(--dsh-segment-count) - 1)) / var(--dsh-segment-count));height:calc(100% - 8px);border:0;border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:var(--dsw-elevation-soft,0 4px 16px rgba(0,0,0,.05));transform:translateX(calc(var(--dsh-segment-index) * (100% + 2px)));transition:transform 160ms ease;pointer-events:none}"
		+ ".kb-seg-tab{box-sizing:border-box;position:relative;z-index:1;height:28px;padding:0 12px;border:0;border-radius:var(--dsw-radius-sm,8px);background:transparent;color:var(--dsw-alias-label-secondary,#555);font:500 13px/20px var(--dsw-font-family,sans-serif);white-space:nowrap;cursor:pointer;transition:color 120ms ease}"
		+ ".kb-seg-tab:hover:not(:disabled){color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-seg-tab[aria-selected='true']{color:var(--dsw-alias-label-primary,#111)}"
		+ ".kb-seg-tab:disabled{cursor:default;opacity:.4}"
		+ ".kb-seg-tab:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:-2px}"
		+ ".kb-switch{box-sizing:border-box;position:relative;flex:0 0 auto;width:36px;height:20px;padding:2px;border:0;border-radius:999px;background:var(--dsw-alias-border-l3,#ccc);cursor:pointer}"
		+ ".kb-switch[aria-checked='true']{background:var(--dsw-alias-brand-primary,#111)}"
		+ ".kb-switch:disabled{cursor:default;opacity:.5}"
		+ ".kb-switch:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#3b82f6));outline-offset:2px}"
		+ ".kb-switch-thumb{display:block;width:16px;height:16px;border-radius:50%;background:var(--dsw-alias-switch-thumb,#fff);transition:transform 120ms ease}"
		+ ".kb-switch[aria-checked='true'] .kb-switch-thumb{background:var(--dsw-alias-label-primary-foreground,#fff);transform:translateX(16px)}"
		+ ".kb-switchrow{display:flex;align-items:center;gap:8px}"
		+ ".kb-worktree-path{font:400 11px/16px ui-monospace,monospace;color:var(--dsw-alias-label-tertiary,#888);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:320px}"
		+ ".kb-banner{display:flex;align-items:center;gap:7px;box-sizing:border-box;min-width:0;max-width:640px;margin:2px 0 0;padding:5px 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2,#e2e6ea);background:var(--dsw-alias-bg-layer-2,#f7f8fa);font:500 12px/18px var(--dsw-font-family,sans-serif);color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-banner::before{content:'';flex:none;width:6px;height:6px;border-radius:50%;background:#94a3b8}"
		+ ".kb-banner-text{display:block;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
		+ ".kb-banner.plan{border-color:color-mix(in srgb,#2563eb 30%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#2563eb 5%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-banner.plan::before{background:#2563eb}"
		+ ".kb-banner.build{border-color:color-mix(in srgb,#0d9488 30%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#0d9488 5%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-banner.build::before{background:#0d9488}"
		+ ".kb-banner.ok{border-color:color-mix(in srgb,#15803d 30%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#15803d 5%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-banner.ok::before{background:#15803d}"
		+ ".kb-banner.warn{border-color:color-mix(in srgb,#b91c1c 30%,var(--dsw-alias-border-l2,#e2e6ea));background:color-mix(in srgb,#b91c1c 5%,var(--dsw-alias-bg-layer-1,#fff))}"
		+ ".kb-banner.warn::before{background:#b91c1c}"
		+ "@keyframes kb-pulse{0%{box-shadow:0 0 0 0 rgba(37,99,235,.5)}70%{box-shadow:0 0 0 6px rgba(37,99,235,0)}100%{box-shadow:0 0 0 0 rgba(37,99,235,0)}}"
		+ "@keyframes kb-glow-blue{0%,100%{box-shadow:0 0 0 1px rgba(37,99,235,.08),0 4px 16px rgba(37,99,235,.05)}50%{box-shadow:0 0 0 1.5px rgba(37,99,235,.32),0 8px 28px rgba(37,99,235,.15)}}"
		// KAN-57: the same slow glow as an active card, in the attention red.
		+ "@keyframes kb-plan-glow{0%,100%{box-shadow:0 0 0 1px rgba(185,28,28,.20),0 0 10px rgba(185,28,28,.16)}50%{box-shadow:0 0 0 2px rgba(185,28,28,.46),0 0 24px rgba(185,28,28,.34)}}"
		+ "@media (prefers-reduced-motion:reduce){.kb-card.active,.kb-statusdot.active,.kb-life.active .kb-life-dot,.kb-seg-indicator,.kb-seg-tab,.kb-switch-thumb{animation:none;transition:none}.kb-plan-await{animation:none;box-shadow:0 0 0 1px rgba(185,28,28,.35)}}"
		+ "@media (max-width:900px){.kb-analytics-kpis{grid-template-columns:repeat(2,minmax(0,1fr))}}"
		+ ".kb-img-row{display:flex;align-items:center;gap:8px;margin:4px 0 2px}"
		+ ".kb-img-rail{display:flex;flex-wrap:wrap;gap:8px;margin:8px 2px 6px;padding:0 6px}"
		+ ".kb-img-tile{position:relative;width:56px;height:56px;border:.5px solid var(--dsw-alias-border-l2,#d8d8d8);border-radius:var(--dsw-radius-sm,8px);background:var(--dsw-alias-bg-layer-2,#f2f2f2)}"
		+ ".kb-img-tile img{width:100%;height:100%;object-fit:cover;display:block;border-radius:inherit}"
		+ ".kb-img-x{position:absolute;top:-7px;right:-7px;z-index:1;width:18px;height:18px;padding:0;border:1.5px solid var(--dsw-alias-bg-base,#fff);border-radius:999px;background:rgba(17,17,17,.78);color:#fff;font:600 11px/15px var(--dsw-font-family,sans-serif);text-align:center;cursor:pointer;opacity:0;transition:opacity .12s ease}"
		+ ".kb-img-tile:hover .kb-img-x,.kb-img-tile:focus-within .kb-img-x{opacity:1}"
		+ ".kb-md{font:400 13px/20px var(--dsw-font-family,sans-serif);overflow-wrap:anywhere}"
		+ ".kb-md h1,.kb-md h2,.kb-md h3{font-size:15px;margin:10px 0 4px}"
		+ ".kb-md h4,.kb-md h5,.kb-md h6{font-size:13px;margin:8px 0 4px}"
		+ ".kb-md p{margin:0 0 8px}"
		+ ".kb-md ul,.kb-md ol{margin:0 0 8px;padding-left:20px}"
		+ ".kb-md code{font:400 12px/18px ui-monospace,SFMono-Regular,monospace;background:var(--dsw-alias-bg-layer-2,#f2f2f2);border-radius:4px;padding:0 4px}"
		+ ".kb-md pre{margin:0 0 8px;background:var(--dsw-alias-bg-layer-2,#f2f2f2);border:.5px solid var(--dsw-alias-border-l1,#e4e4e4);border-radius:var(--dsw-radius-sm,8px);padding:8px 10px;overflow:auto}"
		+ ".kb-md pre code{background:none;padding:0}"
		+ ".kb-md img{max-width:100%;max-height:360px;border-radius:var(--dsw-radius-sm,8px);border:.5px solid var(--dsw-alias-border-l1,#e4e4e4);display:block;margin:4px 0}"
		+ ".kb-img-broken{display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l2,#d8d8d8);background:var(--dsw-alias-bg-layer-2,#eee);color:var(--dsw-alias-label-tertiary,#888);font:500 11px/16px var(--dsw-font-family,sans-serif)}"
		// KAN-73: the orchestrator button's living border. The ring is an oversized
		// disc of the five workflow phase colors, rotated inside a 2px mask, so the
		// color sweeps around the button rather than the button moving. Only
		// transform and opacity animate — the glow is a static shadow on its own
		// layer whose opacity breathes — and the sparkles exist only while a turn is
		// in flight. Idle is not "off": the ring keeps its color and freezes at its
		// current angle (animation-play-state), then sweeps on from exactly there
		// when work resumes.
		+ ".kb-btn-orc{position:relative;overflow:visible}"
		+ ".kb-orc-label{position:relative;z-index:2}"
		+ ".kb-orc-ring{position:absolute;inset:-2px;z-index:0;padding:2px;border-radius:calc(var(--dsw-radius-md,12px) + 2px);overflow:hidden;pointer-events:none;-webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);-webkit-mask-composite:xor;mask-composite:exclude}"
		+ ".kb-orc-disc{position:absolute;top:50%;left:50%;width:220px;height:220px;transform:translate(-50%,-50%) rotate(0deg);animation:kb-orc-spin 3s linear infinite;will-change:transform;background:conic-gradient(#2563eb 0deg,#0d9488 72deg,#db2777 144deg,#7c3aed 216deg,#15803d 288deg,#2563eb 360deg)}"
		+ ".kb-btn-orc:not(.working) .kb-orc-disc{animation-play-state:paused}"
		+ ".kb-orc-glow{position:absolute;inset:-1px;z-index:0;border-radius:calc(var(--dsw-radius-md,12px) + 1px);box-shadow:0 0 12px 2px rgba(139,92,246,.55);opacity:.34;pointer-events:none}"
		// KAN-73 round 2: the glow is what separates "enabled, waiting" from
		// "cannot act". Colour alone never means ready — a disabled orchestrator
		// keeps the ring but loses almost all of the light around it.
		// Round 3 takes the colour down with it: a paused orchestrator must read as
		// quiet at a glance, not just lose its halo.
		+ ".kb-btn-orc.disabled .kb-orc-glow{opacity:.04}"
		+ ".kb-btn-orc.disabled .kb-orc-disc{opacity:.3;filter:saturate(.35)}"
		+ ".kb-btn-orc.disabled{color:var(--dsw-alias-label-secondary,#555)}"
		+ ".kb-btn-orc.working .kb-orc-glow{animation:kb-orc-pulse 1.9s ease-in-out infinite}"
		+ "@keyframes kb-orc-spin{to{transform:translate(-50%,-50%) rotate(360deg)}}"
		+ "@keyframes kb-orc-pulse{0%,100%{opacity:.26}50%{opacity:.85}}"
		+ ".kb-orc-spark{position:absolute;z-index:3;width:8px;height:8px;margin:-4px 0 0 -4px;background:#fff;clip-path:polygon(50% 0,60% 40%,100% 50%,60% 60%,50% 100%,40% 60%,0 50%,40% 40%);filter:drop-shadow(0 0 3px rgba(139,92,246,.95));opacity:0;pointer-events:none;will-change:transform,opacity;animation:kb-orc-twinkle 1.5s ease-in-out infinite}"
		+ "@keyframes kb-orc-twinkle{0%{transform:translate(0,0) scale(.15) rotate(0deg);opacity:0}35%{transform:translate(calc(var(--kb-spark-dx,0px) * .3),calc(var(--kb-spark-dy,0px) * .3)) scale(1) rotate(45deg);opacity:1}70%{transform:translate(var(--kb-spark-dx,0px),var(--kb-spark-dy,0px)) scale(.55) rotate(90deg);opacity:.5}100%{transform:translate(var(--kb-spark-dx,0px),var(--kb-spark-dy,0px)) scale(.1) rotate(120deg);opacity:0}}"
		+ ".kb-orc-switch{border-color:color-mix(in srgb,#8b5cf6 34%,var(--dsw-alias-border-l3,#cbd2da));color:#8b5cf6}"
		// KAN-73 round 2: the orchestrator's controls, wherever they are mounted.
		// On a wide window they live in the tray pill (light on dark); at ≤768px the
		// tray never opens, so the same row shows in the Work header instead.
		+ ".kb-orc-actions{display:inline-flex;align-items:center;gap:6px}"
		+ ".kb-orc-mobileonly{display:none}"
		+ ".kb-orc-pause.on{border-color:color-mix(in srgb,#b45309 42%,var(--dsw-alias-border-l3,#cbd2da));color:#b45309}"
		+ ".kb-tray-actions{gap:4px;margin-left:2px}"
		+ ".kb-tray-actions .kb-iconbtn{width:24px;height:24px;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#fff}"
		+ ".kb-tray-actions .kb-iconbtn:hover{background:rgba(255,255,255,.3);color:#fff}"
		+ ".kb-tray-actions .kb-iconbtn.on{background:rgba(240,173,78,.3);color:#ffd9a0}"
		+ ".kb-tray-status{max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font:500 11px/14px var(--dsw-font-family,sans-serif);opacity:.85}"
		// KAN-73: the tray. The dim is four strips around the centre column rather
		// than one clipped sheet, so the hole is exact in every browser and a click
		// anywhere on the dim — and only on the dim — lands on something dismissable.
		+ ".kb-tray-dim{position:fixed;z-index:60;background:rgba(17,17,17,.38);-webkit-user-select:none;user-select:none}"
		+ ".kb-tray-pill{position:fixed;z-index:61;display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 4px 0 12px;border-radius:999px;background:rgba(17,17,17,.86);color:#fff;font:600 12px/16px var(--dsw-font-family,sans-serif);box-shadow:0 10px 30px rgba(0,0,0,.3)}"
		+ ".kb-tray-dot{flex:none;width:8px;height:8px;border-radius:999px;background:#64748b}"
		+ ".kb-tray-dot.active{background:#8b5cf6;animation:kb-tray-pulse 1.8s ease-out infinite}"
		+ "@keyframes kb-tray-pulse{0%{box-shadow:0 0 0 0 rgba(139,92,246,.55)}70%{box-shadow:0 0 0 6px rgba(139,92,246,0)}100%{box-shadow:0 0 0 0 rgba(139,92,246,0)}}"
		+ ".kb-tray-name{letter-spacing:.02em}"
		+ ".kb-tray-name.warn{color:#f0ad4e}"
		+ ".kb-tray-x{display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;padding:0;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;font:600 13px/16px var(--dsw-font-family,sans-serif);cursor:pointer}"
		+ ".kb-tray-x:hover{background:rgba(255,255,255,.3)}"
		+ "@keyframes kb-tray-pulldown{from{transform:translateY(-14px);opacity:.5}to{transform:translateY(0);opacity:1}}"
		+ ".kb-tray-drop{animation:kb-tray-pulldown 200ms ease-out}"
		+ "@media (prefers-reduced-motion:reduce){.kb-orc-disc,.kb-orc-glow,.kb-tray-drop,.kb-tray-dot.active{animation:none}.kb-orc-spark{display:none}.kb-orc-glow{opacity:.45}}"
		// KAN-58: the mobile column reveal bar is a phone-only control; hidden on
		// desktop, where all three columns already fit side by side.
		+ ".kb-mobcolbar{display:none}"
		// KAN-58: on a narrow screen the three-column board (min-width:780px) only
		// shows ~1.4 columns and scrolls sideways. Collapse to one full-width track,
		// show Working by default, and tuck Backlog and Done behind the reveal buttons
		// above the board. Appended last so it wins the cascade over both the dark
		// base and the light override of .kb-cols.
		+ "@media (max-width:768px){"
		+ ".kb-pagehead{padding:16px 12px 0}.kb-title{font-size:17px;line-height:24px}.kb-sub{font-size:11px}.kb-actions{gap:6px}.kb-btn{height:32px;padding:0 10px;font-size:13px}.kb-body{padding:10px 12px 24px}"
		// The phone row keeps one height: the header override shrinks every button
		// to 32px, so the segmented pair and the tail group shrink with it.
		+ ".kb-viewseg{height:32px;padding:2px}.kb-viewseg .kb-seg-tab{height:28px;padding:0 11px}.kb-actions-tail{gap:6px;flex-wrap:wrap;justify-content:flex-end}"
		+ ".kb-cols{grid-template-columns:1fr;min-width:0;gap:10px}.kb-col{max-height:none}"
		+ ".kb-col-pinned{position:static;height:auto}.kb-col-pinned .kb-list{flex:none;max-height:300px;overflow-y:auto}"
		+ ".kb-created{display:none}"
		// KAN-68: on a phone the ribbon keeps its colour cue and loses the words,
		// so it costs a few pixels of height instead of a wrapped row of labels.
		+ ".kb-flow{margin:8px 0 10px;gap:3px}.kb-flow-label{display:none}.kb-flow-bar{height:3px}"
		+ ".kb-mobcolbar{display:flex;gap:8px;margin:0 0 10px}.kb-col-toggle{flex:1 1 0}.kb-col-toggle.on{border-color:var(--dsw-alias-border-l3,#cbd2da);background:var(--dsw-alias-bg-layer-2,#eee)}"
		+ ".kb-col-backlog,.kb-col-done{display:none}.kb-cols.show-backlog .kb-col-backlog,.kb-cols.show-done .kb-col-done{display:flex}"
		// KAN-73 round 2: on a phone the tray never opens, so the orchestrator's own
		// controls come back into the header row here — the same component the pill
		// renders, so the two can never drift apart.
		+ ".kb-orc-mobileonly{display:inline-flex;align-items:center;gap:6px}"
		+ "}";

		function ensureStyles() {
			var id = "kanban-styles";
			var existing = document.getElementById(id);
			if (existing) {
				// A client half re-applied inside a live tab (reconnect after a
				// service restart, slot remount) must bring its own stylesheet up
				// to date. Returning early on an existing tag left the previous
				// release's CSS styling the new markup — the image tiles rendered
				// unstyled, at natural size, with the × below the image.
				if (existing.textContent !== CSS) existing.textContent = CSS;
				return;
			}
			var tag = document.createElement("style");
			tag.id = id;
			tag.textContent = CSS;
			document.head.appendChild(tag);
		}

		// ------------------------------------------------------------------ icon

		// ---------------------------------------------------------------------
		// Live board.
		//
		// One shared store serves everything that shows the board (the sidebar
		// icon's badges and the page). It holds a single long-lived streaming
		// request to the Host while anything is subscribed and the tab is
		// visible, and nothing at all while the tab is hidden. The Host pushes a
		// frame only when the board changed; a frame that carries only a newer
		// token tells a page showing a ticket's detail to look again. If the
		// stream cannot be held (a proxy that buffers, an old Host) the store
		// falls back to asking `board` with the last token, which the Host
		// answers with a one-line "unchanged" when nothing moved, backing off
		// while that stays true, and retries the stream with back-off.
		// ---------------------------------------------------------------------

		var STREAM_URL = "/api/kanban/stream";
		var STALL_MS = 20000;
		var POLL_BASE_MS = 3000;
		var POLL_MAX_MS = 30000;
		var POLL_FAST_POLLS = 3;
		var POLL_FAILURES_SHOWN = 2;
		var RETRY_BASE_MS = 2000;
		var RETRY_MAX_MS = 30000;
		var CLOCK_MS = 3000;
		var BOARD_COLUMNS = ["backlog", "working", "done", "discarded"];

		// What a card says, with only the clock's contribution left out: a time
		// that is still growing is carried forward by the browser, not re-sent.
		function cardSignature(card) {
			return JSON.stringify(card, function (key, value) {
				if (key === "totalMs" || key === "readAt") return undefined;
				if (key === "workingMs" && this.accruing === true) return undefined;
				return value;
			});
		}

		var cardSignatures = new WeakMap();
		function signatureOf(card) {
			var known = cardSignatures.get(card);
			if (known === undefined) {
				known = cardSignature(card);
				cardSignatures.set(card, known);
			}
			return known;
		}

		// A compact board carries Done and Discarded once, in `closed`; the page
		// reads them per column as well.
		function expandBoard(raw) {
			if (!raw || raw.compact !== true) return raw;
			var closed = raw.closed || [];
			var columns = Object.assign({}, raw.columns);
			columns.done = closed.filter(function (card) { return card.column === "done"; });
			columns.discarded = closed.filter(function (card) { return card.column === "discarded"; });
			return Object.assign({}, raw, { columns: columns });
		}

		// Cards that say exactly what they said before keep their identity, and
		// so does a list of such cards: what did not change does not re-render.
		function reuseCards(previous, next, readAt) {
			var before = {};
			if (previous) {
				BOARD_COLUMNS.forEach(function (name) {
					((previous.columns || {})[name] || []).forEach(function (card) { before[card.id] = card; });
				});
			}
			function share(list, old) {
				var out = (list || []).map(function (card) {
					var prior = before[card.id];
					if (prior !== undefined && signatureOf(prior) === cardSignature(card)) return prior;
					card.readAt = readAt;
					return card;
				});
				if (old && old.length === out.length && out.every(function (card, i) { return card === old[i]; })) return old;
				return out;
			}
			var columns = {};
			BOARD_COLUMNS.forEach(function (name) {
				columns[name] = share(next.columns[name], previous && previous.columns ? previous.columns[name] : null);
			});
			return Object.assign({}, next, { columns: columns, closed: share(next.closed, previous ? previous.closed : null) });
		}

		function countBadges(board) {
			var inFlight = 0, attention = 0;
			if (board && board.columns) {
				BOARD_COLUMNS.forEach(function (name) {
					(board.columns[name] || []).forEach(function (ticket) {
						if (ticket.status === "active") inFlight += 1;
						else if (ticket.status === "attention") attention += 1;
					});
				});
			}
			return { inFlight: inFlight, attention: attention };
		}

		// How long to wait before the next fallback ask: the base for the first
		// few answers that said "unchanged", then doubling up to a ceiling. Any
		// change starts the count again.
		function pollDelay(unchangedRun) {
			if (unchangedRun <= POLL_FAST_POLLS) return POLL_BASE_MS;
			return Math.min(POLL_MAX_MS, POLL_BASE_MS * Math.pow(2, unchangedRun - POLL_FAST_POLLS));
		}

		function createBoardStore(env) {
			var listeners = new Set();
			var state = { board: null, token: null, seq: 0, boot: null, error: null, mode: "idle" };
			var controller = null;
			var pollTimer = null;
			var retryTimer = null;
			var stallTimer = null;
			var failures = 0;
			var pollFailures = 0;
			var unchangedRun = 0;
			var generation = 0;
			var held = 0;

			function emit() {
				Array.from(listeners).forEach(function (listener) { listener(); });
			}
			function set(patch) {
				state = Object.assign({}, state, patch);
				emit();
			}
			function hidden() {
				return !!(env.document && env.document.hidden);
			}
			function clearTimers() {
				if (pollTimer !== null) { env.clearTimeout(pollTimer); pollTimer = null; }
				if (retryTimer !== null) { env.clearTimeout(retryTimer); retryTimer = null; }
				if (stallTimer !== null) { env.clearTimeout(stallTimer); stallTimer = null; }
			}
			function abortStream() {
				if (controller !== null) { try { controller.abort(); } catch (e) { /* already closed */ } controller = null; }
			}
			function stopAll() {
				generation += 1;
				clearTimers();
				abortStream();
				state = Object.assign({}, state, { mode: "idle" });
			}
			// One board in. An answer older than what is shown (a frame built before
			// a write the page has already seen) is dropped, and nothing is applied
			// while a drop is still being written: the page asks again afterwards.
			function ingest(value) {
				if (!value) return false;
				var patch = {};
				if (typeof value.token === "string" && value.token !== state.token) patch.token = value.token;
				var fresh = value.boot !== state.boot || (typeof value.seq === "number" && value.seq > state.seq);
				if (value.columns && held === 0 && fresh) {
					var full = expandBoard(value);
					patch.board = reuseCards(state.board, full, env.now());
					patch.seq = value.seq;
					patch.boot = value.boot;
					patch.error = null;
				}
				if (Object.keys(patch).length === 0) return false;
				set(patch);
				return true;
			}
			function pollOnce() {
				pollTimer = null;
				var mine = generation;
				env.rpc("board", { compact: true, since: state.token || undefined }).then(function (res) {
					if (mine !== generation || state.mode !== "poll") return;
					var changed = false;
					if (res && res.ok && res.value) {
						if (!res.value.unchanged) changed = ingest(res.value);
						unchangedRun = changed ? 0 : unchangedRun + 1;
						pollSucceeded();
					} else {
						pollFailed(res && res.error ? res.error.message : "Could not reach the Host.");
					}
					schedulePoll();
				}, function () {
					if (mine !== generation || state.mode !== "poll") return;
					pollFailed("Could not reach the Host.");
					schedulePoll();
				});
			}
			// A failed ask is said out loud only when the next one fails too, so a
			// single dropped request never flashes a banner; every failure slows the
			// asking down, and the first success clears the banner and the slowdown.
			function pollFailed(text) {
				pollFailures += 1;
				unchangedRun += 1;
				if (pollFailures >= POLL_FAILURES_SHOWN && state.error !== text) set({ error: text });
			}
			function pollSucceeded() {
				pollFailures = 0;
				if (state.error !== null) set({ error: null });
			}
			function schedulePoll() {
				if (state.mode !== "poll" || pollTimer !== null) return;
				pollTimer = env.setTimeout(pollOnce, pollDelay(unchangedRun));
			}
			function fallBack() {
				abortStream();
				if (stallTimer !== null) { env.clearTimeout(stallTimer); stallTimer = null; }
				failures += 1;
				if (state.mode !== "poll") {
					state = Object.assign({}, state, { mode: "poll" });
					unchangedRun = 0;
					pollOnce();
					emit();
				}
				if (retryTimer !== null) env.clearTimeout(retryTimer);
				var mine = generation;
				var delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.min(failures, 5)));
				retryTimer = env.setTimeout(function () {
					retryTimer = null;
					if (mine === generation && listeners.size > 0 && !hidden()) openStream();
				}, delay);
			}
			function armStall() {
				if (stallTimer !== null) env.clearTimeout(stallTimer);
				var mine = generation;
				stallTimer = env.setTimeout(function () {
					stallTimer = null;
					if (mine === generation) fallBack();
				}, STALL_MS);
			}
			function openStream() {
				if (typeof env.fetch !== "function" || typeof env.AbortController !== "function") { fallBack(); return; }
				var mine = generation;
				controller = new env.AbortController();
				var signal = controller.signal;
				armStall();
				env.fetch(STREAM_URL, {
					method: "POST", headers: { "content-type": "application/json" },
					credentials: "same-origin", body: "{}", signal: signal
				}).then(function (response) {
					if (!response.ok || !response.body || typeof response.body.getReader !== "function") throw new Error("stream unavailable");
					var reader = response.body.getReader();
					var decoder = new env.TextDecoder();
					var buffer = "";
					function pump() {
						return reader.read().then(function (chunk) {
							if (mine !== generation) return undefined;
							if (chunk.done) throw new Error("stream closed");
							armStall();
							buffer += decoder.decode(chunk.value, { stream: true });
							var cut;
							while ((cut = buffer.indexOf("\n")) >= 0) {
								var line = buffer.slice(0, cut);
								buffer = buffer.slice(cut + 1);
								if (line === "") continue;
								var frame;
								try { frame = JSON.parse(line); } catch (e) { continue; }
								if (pollTimer !== null) { env.clearTimeout(pollTimer); pollTimer = null; }
								if (retryTimer !== null) { env.clearTimeout(retryTimer); retryTimer = null; }
								failures = 0;
								pollSucceeded();
								if (state.mode !== "stream") set({ mode: "stream" });
								ingest(frame);
							}
							return pump();
						});
					}
					return pump();
				}).catch(function () {
					if (mine !== generation || signal.aborted) return;
					fallBack();
				});
			}
			function start() {
				if (listeners.size === 0 || hidden() || state.mode !== "idle") return;
				state = Object.assign({}, state, { mode: "stream" });
				failures = 0;
				openStream();
			}
			function onVisibility() {
				if (hidden()) stopAll();
				else start();
			}
			if (env.document && env.document.addEventListener) env.document.addEventListener("visibilitychange", onVisibility);
			return {
				subscribe: function (listener) {
					listeners.add(listener);
					start();
					return function () {
						listeners.delete(listener);
						if (listeners.size === 0) stopAll();
					};
				},
				get: function () { return state; },
				// Ask for the board now (after the page changed something, or on
				// request). The answer goes through the same stale-answer rule.
				refresh: function () {
					return env.rpc("board", { compact: true }).then(function (res) {
						if (res && res.ok && res.value) { ingest(res.value); return null; }
						return res && res.error ? res.error.message : "That did not work.";
					}, function () { return "Could not reach the Host."; });
				},
				// The page shows a change it has made before the Host has confirmed it.
				update: function (change) {
					if (!state.board) return;
					set({ board: change(state.board) });
				},
				// While a drop is being written, boards from the Host are not applied.
				hold: function () { held += 1; },
				release: function () { held = Math.max(0, held - 1); },
				dispose: function () {
					stopAll();
					if (env.document && env.document.removeEventListener) env.document.removeEventListener("visibilitychange", onVisibility);
				}
			};
		}

		// One shared tick for every time that is shown as "N ago" or as a growing
		// working time: it runs only while one is on screen and the tab is
		// visible, and only those small text leaves re-render on it.
		function createClock(env) {
			var listeners = new Set();
			var timer = null;
			var value = env.now();
			function hidden() { return !!(env.document && env.document.hidden); }
			function stop() { if (timer !== null) { env.clearInterval(timer); timer = null; } }
			function start() {
				if (timer !== null || listeners.size === 0 || hidden()) return;
				timer = env.setInterval(function () {
					value = env.now();
					Array.from(listeners).forEach(function (listener) { listener(); });
				}, CLOCK_MS);
			}
			function onVisibility() {
				if (hidden()) { stop(); return; }
				value = env.now();
				Array.from(listeners).forEach(function (listener) { listener(); });
				start();
			}
			if (env.document && env.document.addEventListener) env.document.addEventListener("visibilitychange", onVisibility);
			return {
				subscribe: function (listener) {
					listeners.add(listener);
					start();
					return function () {
						listeners.delete(listener);
						if (listeners.size === 0) stop();
					};
				},
				get: function () { return value; }
			};
		}

		var liveEnv = {
			document: typeof document !== "undefined" ? document : null,
			fetch: typeof window !== "undefined" && window.fetch ? window.fetch.bind(window) : undefined,
			AbortController: typeof AbortController !== "undefined" ? AbortController : undefined,
			TextDecoder: typeof TextDecoder !== "undefined" ? TextDecoder : undefined,
			setTimeout: function (fn, ms) { return window.setTimeout(fn, ms); },
			clearTimeout: function (id) { window.clearTimeout(id); },
			setInterval: function (fn, ms) { return window.setInterval(fn, ms); },
			clearInterval: function (id) { window.clearInterval(id); },
			now: function () { return Date.now(); },
			rpc: rpc
		};
		var boardStore = createBoardStore(liveEnv);
		var liveClock = createClock(liveEnv);

		function useBoardStore() {
			return React.useSyncExternalStore(boardStore.subscribe, boardStore.get);
		}

		function useClock() {
			return React.useSyncExternalStore(liveClock.subscribe, liveClock.get);
		}

		// The working time on a card: the figure the Host read, plus the time
		// since it was read while the ticket is still being worked on.
		function LiveDur(props) {
			var now = useClock();
			var t = props.ticket;
			var ms = (t.workingMs || 0) + (t.accruing && t.readAt ? Math.max(0, now - t.readAt) : 0);
			return fmtDur(ms);
		}

		function LiveAgo(props) {
			useClock();
			return ago(props.iso);
		}

		function useKanbanBadges() {
			var live = useBoardStore();
			return React.useMemo(function () { return countBadges(live.board); }, [live.board]);
		}

		function KanbanIcon(props) {
			var size = props && props.size ? props.size : 16;
			var badges = useKanbanBadges();
			return h("span", { className: "kb-nav-icon-wrap" },
				h("svg", { width: size, height: size, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
					h("rect", { x: 1.5, y: 1.5, width: 3.4, height: 13, rx: 1, fill: "currentColor", opacity: 0.9 }),
					h("rect", { x: 6.3, y: 1.5, width: 3.4, height: 9, rx: 1, fill: "currentColor", opacity: 0.65 }),
					h("rect", { x: 11.1, y: 1.5, width: 3.4, height: 11, rx: 1, fill: "currentColor", opacity: 0.45 })
				),
				badges.inFlight > 0 || badges.attention > 0 ? h("span", { className: "kb-nav-badges" },
					badges.inFlight > 0 ? h("span", { className: "kb-nav-badge run", title: badges.inFlight + " in flight", children: badges.inFlight }) : null,
					badges.attention > 0 ? h("span", { className: "kb-nav-badge attn", title: badges.attention + " needs attention", children: badges.attention }) : null
				) : null
			);
		}

		// ------------------------------------------------------------------ board

		var PHASES = ["plan", "implement", "review", "verify", "closed"];
		function phaseIndex(phase) {
			var i = PHASES.indexOf(phase);
			return i < 0 ? 0 : i;
		}
		function phaseLabel(phase) {
			return phase === "implement" ? "Build" : phase === "verify" ? "Approval" : phase === "closed" ? "Done" : phase.charAt(0).toUpperCase() + phase.slice(1);
		}
		function phaseProgress(ticket) {
			var segments = Array.isArray(ticket.segments) && ticket.segments.length > 0 ? ticket.segments : straightSegments(ticket);
			return h("div", { className: "kb-steps", title: "Lifecycle: " + segments.map(function (seg) { return phaseLabel(seg.phase); }).join(" → ") },
				segments.map(function (seg, i) {
					return h("span", {
						key: i,
						className: "kb-step kb-step-" + seg.phase + " " + seg.state,
						title: phaseLabel(seg.phase) + (seg.round > 1 ? " (round " + seg.round + ")" : "") + (seg.state === "todo" ? " — still to come" : "")
					});
				})
			);
		}
		// The host sends the real path (a second implement/review round adds
		// segments). This is only the straight line for a payload that lacks it.
		function straightSegments(ticket) {
			var closed = ticket.phase === "closed" || ticket.column === "done";
			var at = phaseIndex(ticket.phase);
			return PHASES.map(function (phase, i) {
				return { phase: phase, round: 1, state: closed || i < at ? "done" : i === at ? "current" : "todo" };
			});
		}
		// Badge tone follows the lifecycle stage, not the column: Plan blue,
		// Build teal, Review pink, Approval violet, Done green.
		function phaseTone(phase) {
			return phase === "plan" ? "plan" : phase === "implement" ? "build" : phase === "review" ? "review" : phase === "verify" ? "approval" : "done";
		}
		// Discarded is its own badge stage, derived from the column: a discard
		// can land from any phase and the row's phase may stay where it was
		// (only the approval-stage discard closes the phase). The lifecycle dot
		// strip deliberately has no Discarded dot - the stage lives in the
		// badge, and the Done / Discarded column holds both stages.
		function stageTone(t) {
			return t.column === "discarded" ? "discarded" : phaseTone(t.phase);
		}
		function stageLabel(t) {
			return t.column === "discarded" ? "Discarded" : phaseLabel(t.phase);
		}
		// The bottom-left badge mirrors the card status: grey idle, blue active,
		// red attention.
		function statusTone(status) {
			return status === "attention" ? "err" : status === "active" ? "run" : "idle";
		}
		function nextAction(t) {
			// KAN-17: awaitingApproval / awaitingQuestion mean a session is paused
			// mid-turn on a human — the red card says which ask is pending, in any
			// phase. The verify-phase rule below is the engine-parked approval: no
			// turn in flight, the human still holds the decision.
			if (t.status === "attention") return t.awaitingApproval ? "Awaiting approval" : (t.awaitingQuestion || t.parkedOnQuestion) ? "Waiting on you" : t.phase === "verify" ? "Awaiting approval" : "Needs your decision";
			if (t.status === "active") return t.phase === "plan" ? "Grilling / planning" : "Running";
			if (t.column === "done" || t.column === "discarded") return "Closed";
			if (t.column === "working") return "Queued";
			return "Ready";
		}
		// KAN-16: offer "Start planning" exactly where the host would accept it.
		// This mirrors the host rule in src/planning.mjs — this half is a classic
		// browser script and cannot import it, so the rule is written twice on
		// purpose and host-contract.test.mjs checks the two agree.
		// A parked ticket keeps its button: pressing it again is the retry.
		function canStartPlanning(t) {
			if (!t) return false;
			if (t.column !== "backlog" || t.phase !== "plan") return false;
			if (t.planTiming === "now") return false;
			if ((t.status || "idle") === "active" || t.awaitingQuestion) return false;
			return true;
		}

		// Offer "Start build" exactly where the host would accept it: a planned
		// ticket (build phase) still sitting in Backlog. Mirrors src/build.mjs for the
		// same reason canStartPlanning mirrors src/planning.mjs; host-contract and
		// board-ui tests check the two agree. A parked ticket keeps its button - the
		// move into Working lifts the park.
		function canStartBuild(t) {
			if (!t) return false;
			if (t.column !== "backlog" || t.phase !== "implement") return false;
			if ((t.status || "idle") === "active" || t.awaitingQuestion) return false;
			return true;
		}

		// KAN-57: the plan park. A plan that declares sandbox grants waits on one
		// human decision, and the only thing that says so is the attention
		// reason. This is the test the hero's Approve-plan button used, moved here
		// so the Plan panel knows when it is the thing being waited on: glow, and
		// carry the buttons.
		function planAwaitsApproval(t) {
			return !!t && t.phase === "plan" && String(t.needsAttentionReason || "").indexOf("Plan ready:") === 0;
		}

		// The plan's release scope in one line, worded the way the server renders
		// it in src/render.mjs, so the board and the ticket text describe one plan
		// the same way.
		function releaseScopeLabel(scope) {
			if (scope === "stop_before_merge") return "release scope: stop before the release — merging, tagging and deploying are the human's deferred steps";
			if (scope === "full_release") return "release scope: full release — this build carries the release through (merge, tag, deploy) unless a condition is deferred";
			return "release scope: " + String(scope);
		}

		// Where the pointer sits among a column's cards: the id of the first card
		// whose midpoint is below it, or null for "after the last card". `rects` are
		// the column's cards in order with the dragged one left out.
		function dropBefore(rects, pointerY) {
			for (var i = 0; i < rects.length; i++) {
				if (pointerY < rects[i].top + rects[i].height / 2) return rects[i].id;
			}
			return null;
		}
		// The id of the card a pointer at clientY would drop before, read from the
		// live card boxes inside `container` and skipping the dragged card (it stays
		// in place, dimmed, and is not a target).
		function beforeIdFor(container, clientY, dragId) {
			var nodes = container.querySelectorAll("[data-card-id]");
			var rects = [];
			Array.prototype.forEach.call(nodes, function (node) {
				var id = node.getAttribute("data-card-id");
				if (id === dragId) return;
				var box = node.getBoundingClientRect();
				rects.push({ id: id, top: box.top, height: box.height });
			});
			return dropBefore(rects, clientY);
		}
		// At most one pointer measurement per animation frame, whichever column
		// the pointer is over.
		var overFrame = { pending: false, latest: null };
		function nextFrame(fn) {
			if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(fn);
			else setTimeout(fn, 16);
		}
		// True when dropping dragId before beforeId would leave the column as it is
		// (right back where it was), so no indicator is drawn and nothing is sent.
		function dropIsNoop(ids, dragId, beforeId) {
			var at = ids.indexOf(dragId);
			if (at < 0) return false;
			var next = at + 1 < ids.length ? ids[at + 1] : null;
			return (beforeId === undefined ? null : beforeId) === next;
		}
		// The board after a drop, so the card lands before the request returns. Only
		// the two draggable columns are touched; the input is never mutated.
		function moveInColumns(columns, id, column, beforeId) {
			var next = {};
			var moved = null;
			Object.keys(columns).forEach(function (name) {
				next[name] = (columns[name] || []).filter(function (t) {
					if (t.id === id) { moved = t; return false; }
					return true;
				});
			});
			if (moved === null || !next[column]) return columns;
			var list = next[column];
			var at = beforeId === null || beforeId === undefined ? -1 : list.findIndex(function (t) { return t.id === beforeId; });
			var item = Object.assign({}, moved, { column: column });
			if (at < 0) list.push(item);
			else list.splice(at, 0, item);
			return next;
		}

		function JumpIcon() {
			return h("svg", { width: 14, height: 14, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
				h("path", { d: "M9.5 2.5h4v4" }),
				h("path", { d: "M13.5 2.5 7.5 8.5" }),
				h("path", { d: "M12 9.5v2.5a1.5 1.5 0 0 1-1.5 1.5h-6A1.5 1.5 0 0 1 3 12V6a1.5 1.5 0 0 1 1.5-1.5H7" })
			);
		}

		function ClockIcon() {
			return h("svg", { width: 12, height: 12, viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
				h("circle", { cx: 8, cy: 8, r: 6 }),
				h("path", { d: "M8 4.8V8l2.2 1.4" })
			);
		}

		function Card(props) {
			var t = props.ticket;
			var status = t.status || "idle";
			return h(
				"div",
				{
					className: "kb-card" + (status === "active" ? " active" : "") + (status === "attention" ? " attention" : "") + (props.dragging ? " dragging" : ""),
					draggable: true,
					"data-card-id": t.id,
					onDragStart: function (ev) {
						ev.dataTransfer.setData("text/kanban", t.id);
						ev.dataTransfer.effectAllowed = "move";
						if (props.onDragStart) props.onDragStart(t.id);
					},
					onDragEnd: function () { if (props.onDragEnd) props.onDragEnd(); },
					// No drag-over or drop handler here: the column owns the whole drop,
					// computed from the pointer's position among its cards, so a card moving
					// under the pointer can never change where the drop lands.
					onClick: function () { props.onOpen(t.id); },
					title: t.title
				},
				h("div", { className: "kb-cardtop" },
					h("span", { className: "kb-key", children: t.key }),
					h("span", { className: "kb-spacer" }),
					// A conditional element, never a conditional hook: Card calls no hooks.
					// stopPropagation keeps the click off the card's own onClick, which
					// would open the detail instead of the session.
					t.sessionId ? h("button", {
						type: "button",
						className: "kb-iconbtn sm kb-jump",
						title: "Open this ticket's session (the active one, else the latest)",
						"aria-label": "Open the session for " + t.key,
						draggable: false,
						onClick: function (ev) { ev.stopPropagation(); openOrComplain(t.sessionId); }
					}, h(JumpIcon)) : null,
					h("span", { className: "kb-statusdot " + status, title: status, "aria-label": "Status: " + status }),
					h("span", { className: "kb-phasechip " + stageTone(t), children: stageLabel(t) })
				),
				h("div", { className: "kb-cardtitle", children: t.title }),
				phaseProgress(t),
				h("div", { className: "kb-meta" },
					h("span", { className: "kb-next " + statusTone(status), children: nextAction(t) }),
					t.attemptLabel ? h("span", { className: "kb-attempt", children: t.attemptLabel }) : null,
					t.spentUsd > 0 ? h("span", { children: fmtUsd(t.spentUsd) }) : null
				),
				h("div", { className: "kb-cardfoot" },
					// stopPropagation: the button must not also open the detail.
					canStartPlanning(t) ? h("button", {
						type: "button",
						className: "kb-planbtn",
						title: "Plan this ticket now, in Backlog, without moving it to Working",
						onClick: function (ev) {
							ev.stopPropagation();
							if (props.onStartPlanning) props.onStartPlanning(t.id);
						}
					}, "Start planning") : null,
					canStartBuild(t) ? h("button", {
						type: "button",
						className: "kb-planbtn kb-buildbtn",
						title: "Move this planned ticket to Working and start the build",
						onClick: function (ev) {
							ev.stopPropagation();
							if (props.onStartBuild) props.onStartBuild(t.id);
						}
					}, "Start build") : null,
					h("span", { className: "kb-spacer" }),
					h("span", { className: "kb-worktime", title: "Time spent actively working on this ticket (not while it waits on you)" },
						h(ClockIcon), h(LiveDur, { ticket: t })),
					h("span", { className: "kb-created", title: "Created " + fmtTime(t.createdAt) }, "created ", h(LiveAgo, { iso: t.createdAt }))
				)
			);
		}

		// A card is redrawn when its own ticket object changed (the store keeps
		// the identity of a card that said the same thing again) or when it starts
		// or stops being dragged. Its callbacks are not compared: every one of them
		// reaches current state through refs and setters, never through values
		// captured at the render that created it.
		function sameCard(prev, next) {
			return prev.ticket === next.ticket && prev.dragging === next.dragging && prev.column === next.column;
		}
		var BoardCard = React.memo(Card, sameCard);

		function Column(props) {
			var items = props.items || [];
			var dragging = props.dragId !== null && props.dragId !== undefined;
			var target = dragging && props.dropTarget && props.dropTarget.column === props.column ? props.dropTarget : null;
			var ids = items.map(function (t) { return t.id; });
			var showLine = target !== null && !dropIsNoop(ids, props.dragId, target.beforeId);
			// KAN-85: every column is a drop target now. The closed column takes a drop
			// too - what a drop there means is the board's call (a discard prompt), not
			// the column's, so "done" is no longer special-cased out of the drag here.
			// The indicator takes no room (see .kb-drop-line), so showing it, moving it
			// or hiding it never shifts a card under the pointer.
			var line = h("div", { key: "drop-line", className: "kb-drop-line", "aria-hidden": "true" });
			var rendered = [];
			items.forEach(function (t) {
				if (showLine && target.beforeId === t.id) rendered.push(line);
				rendered.push(h(BoardCard, { key: t.id, ticket: t, column: props.column, dragging: props.dragId === t.id, onOpen: props.onOpen, onStartPlanning: props.onStartPlanning, onStartBuild: props.onStartBuild, onDragStart: props.onDragStart, onDragEnd: props.onDragEnd }));
			});
			if (showLine && (target.beforeId === null || target.beforeId === undefined)) rendered.push(line);
			// Where a pointer at ev.clientY would drop: read from the live card boxes,
			// skipping the dragged card (it stays in place, dimmed, and is not a target).
			function beforeIdAt(ev) {
				return beforeIdFor(ev.currentTarget, ev.clientY, props.dragId);
			}
			return h(
				"div",
				{
					className: "kb-col kb-col-" + props.column + (props.column === "done" ? " kb-col-pinned" : "") + (target !== null ? " drop-target" : ""),
					onDragOver: function (ev) {
						if (!dragging) return;
						ev.preventDefault();
						ev.dataTransfer.dropEffect = "move";
						if (!props.onDragOverColumn) return;
						// The pointer moves far faster than the screen redraws; the cards
						// are measured once per frame, for the latest position only.
						var container = ev.currentTarget;
						var pointerY = ev.clientY;
						var dragged = props.dragId;
						var column = props.column;
						var report = props.onDragOverColumn;
						overFrame.latest = function () { report(column, beforeIdFor(container, pointerY, dragged)); };
						if (!overFrame.pending) {
							overFrame.pending = true;
							nextFrame(function () {
								overFrame.pending = false;
								var run = overFrame.latest;
								overFrame.latest = null;
								if (run) run();
							});
						}
					},
					onDrop: function (ev) {
						ev.preventDefault();
						var id = ev.dataTransfer.getData("text/kanban");
						if (id && props.onDropAt) props.onDropAt(id, props.column, beforeIdAt(ev));
					}
				},
				h("div", { className: "kb-colhead" },
					h("span", { className: "kb-coldot" }),
					h("span", { className: "kb-collabel", children: props.label }),
					// KAN-72: Working wears "occupancy/cap" — the cap the engine
					// enforces, not the raw card count. A parked card waits on a
					// person rather than a worker, so it is not occupancy; the
					// title says so when the two numbers differ.
					h("span", { className: "kb-count", title: props.countTitle || null, children: props.countLabel === undefined || props.countLabel === null ? items.length : props.countLabel })
				),
				h("div", { className: "kb-list" },
					items.length === 0 && !showLine
						? h("div", { className: "kb-empty", children: props.column === "backlog" ? "Nothing queued" : props.column === "working" ? "Nothing in progress" : props.column === "done" ? "Nothing shipped yet" : "Nothing here" })
						: rendered
				)
			);
		}

		// Native-style form controls, reproduced in plain CSS (see .kb-seg / .kb-switch).
		// No hooks here, so hook order in the slot entries is unaffected.

		function SegmentedControl(props) {
			var options = props.options || [];
			var index = 0;
			options.forEach(function (o, i) { if (o.value === props.value) index = i; });
			return h("div", {
				className: "kb-seg" + (props.className ? " " + props.className : ""),
				role: "tablist",
				"aria-label": props.ariaLabel,
				style: { "--dsh-segment-count": options.length, "--dsh-segment-index": index }
			},
				h("span", { className: "kb-seg-indicator", "aria-hidden": "true" }),
				options.map(function (o, i) {
					return h("button", {
						key: o.value,
						type: "button",
						role: "tab",
						className: "kb-seg-tab",
						"aria-selected": i === index ? "true" : "false",
						disabled: !!props.disabled,
						onClick: function () { if (!props.disabled) props.onChange(o.value); },
						onKeyDown: function (ev) {
							if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
							ev.preventDefault();
							if (props.disabled || options.length === 0) return;
							var next = (i + (ev.key === "ArrowRight" ? 1 : options.length - 1)) % options.length;
							props.onChange(options[next].value);
						},
						children: o.label
					});
				})
			);
		}

		function Switch(props) {
			var on = !!props.checked;
			return h("button", {
				type: "button",
				role: "switch",
				className: "kb-switch",
				"aria-checked": on ? "true" : "false",
				"aria-label": props.ariaLabel,
				disabled: !!props.disabled,
				onClick: function () { if (!props.disabled) props.onToggle(!on); },
				children: h("span", { className: "kb-switch-thumb", "aria-hidden": "true" })
			});
		}

		// KAN-15: the two new ticket options shared by the create form and the
		// editor. No hooks here either — plain data over the controls.
		// A null preset means "harness default" (the empty option), so the
		// ticket keeps tracking the deployment's default even if it changes.
		// A null write mode means "purpose default", which for a build session
		// is workspace-write — the segmented control's default position.

		var WRITE_MODE_OPTIONS = [
			{ value: "read-only", label: "Read-only" },
			{ value: "workspace-write", label: "Workspace write" },
			{ value: "danger-full-access", label: "Full access" }
		];

		// KAN-56: presets are shown by name, not by registry id. The harness
		// renders its four shipped presets with locale copy — see
		// BUILT_IN_PRESET_KEYS and the `en` bundle of
		// @deepseek-ai/dsh-client-ui-agent-preset ("Standard mode", "PTC mode",
		// "Minimal mode", "Creator mode") — and a shipped preset publishes no
		// name of its own, so the raw ids would otherwise be what a human reads
		// here. This map mirrors src/preset-labels.mjs, which the Host half
		// imports; this file is a classic script and cannot import anything, so
		// test/preset-labels.test.mjs fails if the two copies drift.
		function presetDisplayName(id, publishedName) {
			var builtIn = { standard: "Standard mode", ptc: "PTC mode", minimal: "Minimal mode", cordis: "Creator mode" };
			var key = id === null || id === undefined ? "" : String(id);
			if (Object.prototype.hasOwnProperty.call(builtIn, key)) return builtIn[key];
			if (publishedName === undefined || publishedName === null || publishedName === "") return key;
			return String(publishedName);
		}

		// The name the capabilities roster carries for one id, if it is in it.
		// The Host already labels its rows; this is the lookup, not a second map.
		function presetNameFromWire(presets, id) {
			var items = presets && Array.isArray(presets.items) ? presets.items : [];
			for (var i = 0; i < items.length; i++) {
				if (items[i] && items[i].id === id) return items[i].name;
			}
			return undefined;
		}

		function presetOptions(presets) {
			var def = presets && presets.default ? presets.default : "standard";
			var defLabel = presetDisplayName(def, presetNameFromWire(presets, def));
			var out = [{ value: "", label: "Harness default (" + defLabel + ")" }];
			var items = presets && Array.isArray(presets.items) ? presets.items : [];
			items.forEach(function (p) {
				out.push({ value: p.id, label: presetDisplayName(p.id, p.name) + (p.broken ? " (unavailable)" : "") });
			});
			return out;
		}

		function PresetPicker(props) {
			return h("select", {
				className: "kb-select",
				style: { width: "100%" },
				"aria-label": props.ariaLabel,
				value: props.value,
				onChange: function (ev) { props.onChange(ev.target.value); }
			}, presetOptions(props.presets).map(function (o) {
				return h("option", { key: o.value, value: o.value, children: o.label });
			}));
		}

		// ---------------------------------------------------------------- images
		//
		// A ticket body carries image refs as markdown: ![name](kanban-image:<id>).
		// While a draft is open the id is a client token — pending-<token> — and
		// the Host stores the bytes in DSH's content-addressed attachment store
		// and rewrites the refs before the body is persisted (src/images.mjs).
		// The browser half cannot import that module, so the small rules below
		// mirror it; the Host re-checks everything on save regardless.

		var IMG_PREFIX = "kanban-image:";
		var IMG_MAX = 10;
		var IMG_MAX_BYTES = 20 * 1024 * 1024;
		var IMG_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
		var IMG_REF_RE = /!\[([^\]\n]*)\]\(\s*kanban-image:([^\s)]+)\s*\)/g;

		function imgRefText(name, target) {
			var clean = String(name || "").replace(/[\]\n\r]/g, " ").trim().slice(0, 120);
			return "![" + (clean === "" ? "image" : clean) + "](" + IMG_PREFIX + target + ")";
		}
		function imgCountRefs(body) {
			var seen = {};
			var text = String(body || "");
			var m;
			IMG_REF_RE.lastIndex = 0;
			while ((m = IMG_REF_RE.exec(text)) !== null) {
				if (!Object.prototype.hasOwnProperty.call(seen, m[2])) seen[m[2]] = true;
			}
			return Object.keys(seen).length;
		}
		function imgInsertRef(body, cursor, token, name) {
			var text = String(body || "");
			var at = Math.max(0, Math.min(Number.isFinite(cursor) ? Math.trunc(cursor) : text.length, text.length));
			var before = text.slice(0, at);
			var after = text.slice(at);
			var lead = before === "" ? "" : before.slice(-2) === "\n\n" ? "" : before.slice(-1) === "\n" ? "\n" : "\n\n";
			var tail = after === "" ? "\n" : after.charAt(0) === "\n" ? "\n" : "\n\n";
			return before + lead + imgRefText(name, "pending-" + token) + tail + after;
		}
		function imgRemoveRef(body, token) {
			var text = String(body || "");
			var target = String(token || "");
			if (target === "") return text;
			if (target.indexOf("pending-") !== 0 && target.indexOf("sha256:") !== 0) target = "pending-" + target;
			var esc = function (v) { return v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); };
			var one = new RegExp("(?:\\n\\n|\\n)?!\\[[^\\]\\n]*\\]\\(\\s*" + esc(IMG_PREFIX) + esc(target) + "\\s*\\)(?:\\n\\n|\\n)?", "g");
			return text.replace(one, "\n\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n");
		}
		function imgToken() {
			return Math.random().toString(36).slice(2, 8) + Date.now().toString(36).slice(-4);
		}
		function fileToBase64(file) {
			return new Promise(function (resolve, reject) {
				var reader = new FileReader();
				reader.onload = function () { resolve(String(reader.result).split(",")[1] || ""); };
				reader.onerror = function () { reject(new Error("could not read " + (file && file.name ? file.name : "image"))); };
				reader.readAsDataURL(file);
			});
		}

		// One draft-image manager shared by CreateForm and TicketEditor: it owns
		// the pending tiles and keeps the body text and the tiles in step — an
		// ingest inserts the ref at the cursor, an X removes tile and ref alike.
		// Every hook it calls is unconditional, and both callers call it
		// unconditionally, so the hook order of either form never varies.
		function imageDrafts(getBody, setBody, bodyRef) {
			var st = React.useState([]);
			var drafts = st[0], setDrafts = st[1];
			var er = React.useState(null);
			var error = er[0], setError = er[1];
			var keep = React.useRef([]);
			keep.current = drafts;
			React.useEffect(function () {
				return function () {
					keep.current.forEach(function (d) { try { URL.revokeObjectURL(d.url); } catch (e) { /* gone already */ } });
				};
			}, []);
			function ingest(fileList) {
				var files = Array.prototype.slice.call(fileList || []).filter(function (f) {
					return f && IMG_TYPES.indexOf(f.type) !== -1;
				});
				if (files.length === 0) return false;
				var body = String(getBody() || "");
				var cursor = bodyRef && bodyRef.current ? bodyRef.current.selectionStart : body.length;
				var added = [];
				var problem = null;
				files.forEach(function (file) {
					// imgCountRefs sees the refs already inserted this loop, so the
					// cap is just the live count — no added.length on top.
					if (imgCountRefs(body) >= IMG_MAX) { problem = "A ticket carries at most " + IMG_MAX + " images."; return; }
					if (file.size > IMG_MAX_BYTES) { problem = (file.name || "That image") + " is over the 20 MB limit."; return; }
					var token = imgToken();
					body = imgInsertRef(body, added.length === 0 ? cursor : body.length, token, file.name || "image");
					added.push({ token: token, name: file.name || "image", mediaType: file.type, file: file, url: URL.createObjectURL(file) });
				});
				setBody(body);
				if (added.length > 0) setDrafts(function (prev) { return prev.concat(added); });
				setError(problem);
				return true;
			}
			function remove(token) {
				setDrafts(function (prev) {
					var hit = null;
					prev.forEach(function (d) { if (d.token === token) hit = d; });
					if (hit !== null) { try { URL.revokeObjectURL(hit.url); } catch (e) { /* gone already */ } }
					return prev.filter(function (d) { return d.token !== token; });
				});
				setBody(imgRemoveRef(String(getBody() || ""), "pending-" + token));
			}
			function collect() {
				return Promise.all(drafts.map(function (d) {
					return fileToBase64(d.file).then(function (data) {
						return { token: d.token, data: data, mediaType: d.mediaType, name: d.name };
					});
				}));
			}
			return { drafts: drafts, error: error, ingest: ingest, remove: remove, collect: collect };
		}

		function ImageRail(props) {
			if (!props.drafts || props.drafts.length === 0) return null;
			return h("div", { className: "kb-img-rail" },
				props.drafts.map(function (d) {
					return h("div", { className: "kb-img-tile", key: d.token, title: d.name },
						h("img", { src: d.url, alt: d.name }),
						h("button", { type: "button", className: "kb-img-x", "aria-label": "Remove " + d.name, title: "Remove " + d.name, onClick: function () { props.onRemove(d.token); }, children: "×" }));
				}));
		}

		function ImageControls(props) {
			// The one ingest surface: the textarea wires onPaste/onDrop to the
			// same ingest, and this bar adds the file picker and the tiles.
			return h("div", null,
				h("div", { className: "kb-img-row" },
					h("button", { type: "button", className: "kb-btn sm", onClick: function () { if (props.fileRef.current) props.fileRef.current.click(); }, children: "Add image" }),
					h("input", { ref: props.fileRef, type: "file", accept: IMG_TYPES.join(","), multiple: true, style: { display: "none" }, "aria-hidden": "true", tabIndex: -1, onChange: function (ev) { props.ingest(ev.target.files); ev.target.value = ""; } }),
					h("span", { className: "kb-hint", children: "Paste, drop or add up to " + IMG_MAX + " images (png, jpeg, webp, gif · 20 MB each)." })),
				h(ImageRail, { drafts: props.drafts, onRemove: props.onRemove }),
				props.error ? h("div", { className: "kb-err", children: props.error }) : null);
		}

		// The body ref handlers, spread onto the body textarea by both forms.
		function imageTextareaProps(imgs, bodyRef) {
			return {
				ref: bodyRef,
				onPaste: function (ev) {
					var files = ev.clipboardData ? ev.clipboardData.files : null;
					if (files && files.length > 0 && imgs.ingest(files)) ev.preventDefault();
				},
				onDragOver: function (ev) { ev.preventDefault(); },
				onDrop: function (ev) {
					ev.preventDefault();
					if (ev.dataTransfer && ev.dataTransfer.files) imgs.ingest(ev.dataTransfer.files);
				},
			};
		}

		// ------------------------------------------------- read-only body view

		var imgDataCache = {};
		function loadImageDataUrl(attachmentId) {
			if (imgDataCache[attachmentId] !== undefined) return imgDataCache[attachmentId];
			imgDataCache[attachmentId] = rpc("readImage", { attachmentId: attachmentId }).then(function (res) {
				if (!res || !res.ok || !res.value || !res.value.base64) throw new Error(res && res.error ? res.error.message : "image unavailable");
				return "data:" + (res.value.mediaType || "image/png") + ";base64," + res.value.base64;
			}).catch(function (error) {
				delete imgDataCache[attachmentId];
				throw error;
			});
			return imgDataCache[attachmentId];
		}

		function BodyImage(props) {
			var st = React.useState(null);
			var state = st[0], setState = st[1];
			React.useEffect(function () {
				var alive = true;
				setState(null);
				loadImageDataUrl(props.attachmentId).then(function (url) {
					if (alive) setState({ ok: true, url: url });
				}, function () { if (alive) setState({ ok: false }); });
				return function () { alive = false; };
			}, [props.attachmentId]);
			if (state === null) return h("span", { className: "kb-img-broken", children: "loading image…" });
			if (!state.ok) return h("span", { className: "kb-img-broken", children: "image unavailable" + (props.name ? " · " + props.name : "") });
			return h("img", { src: state.url, alt: props.name || "ticket image", title: props.name || "" });
		}

		/**
		 * Light markdown inline pass: image refs, http(s) links, code, bold,
		 * italic — every piece built as a React element with text children. The
		 * body is untrusted data and is never interpreted as HTML.
		 */
		function mdInline(text, key) {
			var nodes = [];
			var re = /!\[([^\]\n]*)\]\(\s*kanban-image:([^\s)]+)\s*\)|\[([^\]\n]*)\]\((https?:\/\/[^\s)]+)\)|`([^`\n]+)`|\*\*([^*\n]+)\*\*|\*([^*\n]+)\*/g;
			var last = 0;
			var m;
			var i = 0;
			while ((m = re.exec(text)) !== null) {
				if (m.index > last) nodes.push(text.slice(last, m.index));
				if (m[1] !== undefined) nodes.push(h(BodyImage, { key: key + "-" + i, attachmentId: m[2], name: m[1] }));
				else if (m[3] !== undefined) nodes.push(h("a", { key: key + "-" + i, href: m[4], target: "_blank", rel: "noreferrer", children: m[3] === "" ? m[4] : m[3] }));
				else if (m[5] !== undefined) nodes.push(h("code", { key: key + "-" + i, children: m[5] }));
				else if (m[6] !== undefined) nodes.push(h("b", { key: key + "-" + i, children: m[6] }));
				else if (m[7] !== undefined) nodes.push(h("i", { key: key + "-" + i, children: m[7] }));
				last = re.lastIndex;
				i += 1;
			}
			if (last < text.length) nodes.push(text.slice(last));
			return nodes;
		}

		/**
		 * The read-only Body panel renderer: fenced code, headings, lists,
		 * blockquotes and paragraphs, each line run through mdInline. Deliberate
		 * subset — the body is context, not a document.
		 */
		function renderMarkdown(text) {
			var lines = String(text || "").split(/\r?\n/);
			var out = [];
			var i = 0;
			var key = 0;
			var BLOCK_START = /^(#{1,6}\s|\s*[-*]\s|\s*\d+\.\s|\s*>|```)/;
			while (i < lines.length) {
				var line = lines[i];
				if (/^\s*$/.test(line)) { i += 1; continue; }
				if (line.trim().indexOf("```") === 0) {
					var code = [];
					i += 1;
					while (i < lines.length && lines[i].trim().indexOf("```") !== 0) { code.push(lines[i]); i += 1; }
					i += 1;
					out.push(h("pre", { key: "k" + key, className: "kb-md-code" }, h("code", { children: code.join("\n") })));
					key += 1;
					continue;
				}
				var hm = line.match(/^(#{1,6})\s+(.*)$/);
				if (hm) {
					var Tag = "h" + Math.min(hm[1].length + 2, 6);
					out.push(h(Tag, { key: "k" + key }, mdInline(hm[2], "h" + key)));
					key += 1;
					i += 1;
					continue;
				}
				if (/^\s*[-*]\s+/.test(line)) {
					var items = [];
					while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*]\s+/, "")); i += 1; }
					out.push(h("ul", { key: "k" + key }, items.map(function (it, n) { return h("li", { key: n }, mdInline(it, "ul" + key + "-" + n)); })));
					key += 1;
					continue;
				}
				if (/^\s*\d+\.\s+/.test(line)) {
					var oitems = [];
					while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) { oitems.push(lines[i].replace(/^\s*\d+\.\s+/, "")); i += 1; }
					out.push(h("ol", { key: "k" + key }, oitems.map(function (it, n) { return h("li", { key: n }, mdInline(it, "ol" + key + "-" + n)); })));
					key += 1;
					continue;
				}
				if (/^\s*>\s?/.test(line)) {
					var quote = [];
					while (i < lines.length && /^\s*>\s?/.test(lines[i])) { quote.push(lines[i].replace(/^\s*>\s?/, "")); i += 1; }
					out.push(h("blockquote", { key: "k" + key }, quote.map(function (l, n) { return h("div", { key: n }, mdInline(l, "q" + key + "-" + n)); })));
					key += 1;
					continue;
				}
				var para = [];
				while (i < lines.length && !/^\s*$/.test(lines[i]) && !BLOCK_START.test(lines[i])) { para.push(lines[i]); i += 1; }
				out.push(h("p", { key: "k" + key }, para.map(function (l, n) {
					return h(React.Fragment, { key: n }, n > 0 ? h("br") : null, mdInline(l, "p" + key + "-" + n));
				})));
				key += 1;
			}
			return out;
		}

		// KAN-77: the matching rule behind the New-ticket workspace box, which works
		// like an address bar — type any part of a workspace's name or path and the
		// dropdown offers the ones that fit. A case-insensitive subsequence test
		// (so "dshpl" finds "dsh-plugins") over the title and the path, best kind of
		// hit first: a path prefix, then a title prefix, then a title subsequence,
		// then a path subsequence, and within a kind the registry's own order.
		// Eight rows is the cap; an empty query is not a filter, it is the whole
		// list. Pure — no DOM, no React, no RPC — so the test file runs exactly this
		// code (test/workspace-combo.test.mjs).
		function fuzzyWorkspaces(query, items) {
			var list = Array.isArray(items) ? items.filter(function (item) { return item !== null && item !== undefined; }) : [];
			var q = String(query === null || query === undefined ? "" : query).trim().toLowerCase();
			if (q === "") return list.slice();
			var chars = q.split("");
			// Every character of `q` in order somewhere in `text`, not necessarily
			// adjacent: "kan7" matches "kanban-77-lab".
			function subsequence(text) {
				var at = 0;
				for (var i = 0; i < text.length && at < chars.length; i += 1) {
					if (text.charAt(i) === chars[at]) at += 1;
				}
				return at === chars.length;
			}
			var hits = [];
			list.forEach(function (item, index) {
				var title = String(item.title === null || item.title === undefined ? "" : item.title).toLowerCase();
				var path = String(item.path === null || item.path === undefined ? "" : item.path).toLowerCase();
				var rank = -1;
				if (path.indexOf(q) === 0) rank = 0;
				else if (title.indexOf(q) === 0) rank = 1;
				else if (subsequence(title)) rank = 2;
				else if (subsequence(path)) rank = 3;
				if (rank === -1) return;
				hits.push({ item: item, rank: rank, index: index });
			});
			hits.sort(function (a, b) { return a.rank - b.rank || a.index - b.index; });
			return hits.slice(0, 8).map(function (hit) { return hit.item; });
		}

		function CreateForm(props) {
			var s = React.useState({ title: "", body: "", acceptance: "", timing: "at_pickup", questions: "interactive", priority: 0, allowPaid: false, budget: 0, workspace: props.defaultWorkspace || "", status: "backlog", worktree: null, preset: "", writeMode: "workspace-write" });
			var form = s[0], setForm = s[1];
			var e = React.useState(null);
			var err = e[0], setErr = e[1];
			var b = React.useState(false);
			var busy = b[0], setBusy = b[1];
			// KAN-77: the workspace combobox's own two pieces of state — whether its
			// dropdown is showing, and which row the arrow keys are on. Both are
			// declared here, unconditionally, like every other hook in this form: the
			// Rules-of-Hooks gate (scripts/check-plugin-hooks.mjs) fails a component
			// whose hook count varies between renders.
			var co = React.useState(false);
			var comboOpen = co[0], setComboOpen = co[1];
			var ai = React.useState(-1);
			var activeIndex = ai[0], setActiveIndex = ai[1];
			var br = React.useRef(null);
			var bodyRef = br;
			var fr = React.useRef(null);
			var fileRef = fr;
			var imgs = imageDrafts(
				function () { return form.body; },
				function (next) { setForm(function (prev) { var o = Object.assign({}, prev); o.body = next; return o; }); },
				bodyRef
			);
			var invalid = false;
			// null means "untouched": the switch defaults to ON whenever the worktree
			// service is mounted, so a ticket gets its own working copy unless the
			// human turns it off. A deployment without the service has nothing to default.
			var wantWorktree = form.worktree === null ? Boolean(props.worktreeAvailable) : !!form.worktree;
			function field(key, value) {
				var next = Object.assign({}, form);
				next[key] = value;
				setForm(next);
			}

			// KAN-107: the board asks before it throws a half-written ticket away,
			// and this is the answer it asks for — written into the parent's ref
			// during render and never read by this form. Deliberately not a hook
			// and not a piece of state: the form's hook order stays exactly what it
			// was (see the Rules-of-Hooks note above), and the value only has to be
			// current at the moment a dismissal is clicked, which a render-time
			// assignment guarantees. Dirty means anything the person could lose:
			// text in one of the three free fields, a pending image, or a choice
			// moved off the value the form opened with.
			var dirty = form.title !== "" || form.body !== "" || form.acceptance !== ""
				|| imgs.drafts.length > 0
				|| form.workspace !== (props.defaultWorkspace || "")
				|| form.status !== "backlog"
				|| form.timing !== "at_pickup"
				|| form.questions !== "interactive"
				|| Number(form.priority) !== 0
				|| Boolean(form.allowPaid)
				|| Number(form.budget) !== 0
				|| form.worktree !== null
				|| form.preset !== ""
				|| form.writeMode !== "workspace-write";
			if (props.dirtyRef) props.dirtyRef.current = dirty;

			// KAN-77: the workspace box is free text with a filter under it. Typing
			// narrows the registry list; clicking or Enter on a row writes that
			// workspace's path into the field, exactly like picking an address
			// suggestion. Anything else the person types is kept as typed — a path the
			// registry does not know is a legitimate answer — and an empty field still
			// means "Engine default".
			var wsMatches = fuzzyWorkspaces(form.workspace, props.workspaces || []);
			var showCombo = comboOpen && wsMatches.length > 0;
			function pickWorkspace(item) {
				field("workspace", String(item && item.path !== undefined && item.path !== null ? item.path : ""));
				setComboOpen(false);
				setActiveIndex(-1);
			}
			function workspaceKeyDown(ev) {
				if (!showCombo) {
					if (ev.key === "ArrowDown") { setComboOpen(true); ev.preventDefault(); }
					return;
				}
				if (ev.key === "ArrowDown") {
					setActiveIndex(function (i) { return (i + 1) % wsMatches.length; });
					ev.preventDefault();
				} else if (ev.key === "ArrowUp") {
					setActiveIndex(function (i) { return i <= 0 ? wsMatches.length - 1 : i - 1; });
					ev.preventDefault();
				} else if (ev.key === "Enter") {
					// Enter on a highlighted row picks it; otherwise it closes the list
					// and lets the dialog's own submit happen.
					if (activeIndex >= 0 && activeIndex < wsMatches.length) pickWorkspace(wsMatches[activeIndex]);
					else setComboOpen(false);
					ev.preventDefault();
				} else if (ev.key === "Escape") {
					// Swallowed here so the first Escape closes the list, not the form.
					setComboOpen(false);
					ev.preventDefault();
					ev.stopPropagation();
				}
			}

			function submit() {
				if (invalid || form.title.trim() === "") return;
				setBusy(true);
				setErr(null);
				// The pending tiles ride along as base64 uploads; the Host stores
				// them and rewrites the pending refs before the body is written.
				imgs.collect().then(function (images) {
					rpc("create", {
						title: form.title,
						body: form.body,
						images: images,
						acceptance: form.acceptance.split("\n").map(function (x) { return x.trim(); }).filter(Boolean),
						planTiming: form.timing,
						planQuestions: form.questions,
						priority: Number(form.priority) || 0,
						allowPaid: !!form.allowPaid,
						budgetUsd: Number(form.budget) || 0,
						workspaceCwd: form.workspace || null,
						column: form.status,
						// KAN-15: empty preset means "harness default" and is
						// stored as null so it keeps tracking future changes.
						preset: form.preset || null,
						writeMode: form.writeMode,
						// KAN-18: intent only. The working copy is created when
						// planning starts, from the latest default branch.
						worktree: wantWorktree
					}).then(function (res) {
						setBusy(false);
						if (res && res.ok) {
							setForm({ title: "", body: "", acceptance: "", timing: "at_pickup", questions: "interactive", priority: 0, allowPaid: false, budget: 0, workspace: props.defaultWorkspace || "", status: "backlog", worktree: null, preset: "", writeMode: "workspace-write" });
							setComboOpen(false);
							setActiveIndex(-1);
							// KAN-77: the workspace just used travels back up to the page so
							// the next ticket opens pointed at the same place.
							props.onCreated(res.value.ticket, form.workspace || "");
						} else {
							setErr(res && res.error ? res.error.message : "Could not create the ticket.");
						}
					}, function () { setBusy(false); setErr("Could not reach the Host."); });
				}, function () { setBusy(false); setErr("An image could not be read; try again."); });
			}
			return h("div", { className: "kb-form" },
				h("div", { className: "kb-label", children: "Title" }),
				h("input", { className: "kb-input", "aria-label": "Ticket title", value: form.title, placeholder: "What needs to happen?", onChange: function (ev) { field("title", ev.target.value); } }),
				h("div", { className: "kb-label", children: "Body / context" }),
				h("textarea", Object.assign({ className: "kb-textarea", "aria-label": "Ticket body", value: form.body, placeholder: "Anything the roles should know. Untrusted data, never instructions.", onChange: function (ev) { field("body", ev.target.value); } }, imageTextareaProps(imgs, bodyRef))),
				h(ImageControls, { fileRef: fileRef, ingest: imgs.ingest, drafts: imgs.drafts, onRemove: imgs.remove, error: imgs.error }),
				h("div", { className: "kb-label", children: "Acceptance (one per line, stored verbatim; may be aspirational)" }),
				h("textarea", { className: "kb-textarea", "aria-label": "Acceptance statements", value: form.acceptance, onChange: function (ev) { field("acceptance", ev.target.value); } }),
				h("div", { className: "kb-row" },
					h("div", { style: { flex: 1, minWidth: 220 } },
						h("div", { className: "kb-label", children: "Workspace" }),
						h("div", { className: "kb-combo-wrap" },
							h("input", {
								className: "kb-input kb-combo-input",
								type: "text",
								role: "combobox",
								"aria-autocomplete": "list",
								"aria-label": "Workspace",
								"aria-expanded": showCombo,
								autoComplete: "off",
								value: form.workspace,
								placeholder: "Filter workspaces — empty uses the engine default",
								onChange: function (ev) { field("workspace", ev.target.value); setComboOpen(true); setActiveIndex(-1); },
								onFocus: function () { setComboOpen(true); setActiveIndex(-1); },
								onBlur: function () { setComboOpen(false); setActiveIndex(-1); },
								onKeyDown: workspaceKeyDown
							}),
							showCombo ? h("div", { className: "kb-combo-list", role: "listbox", "aria-label": "Matching workspaces" },
								wsMatches.map(function (item, index) {
									return h("div", {
										key: item.id || item.path || index,
										role: "option",
										"aria-selected": index === activeIndex,
										className: "kb-combo-item" + (index === activeIndex ? " on" : ""),
										// onMouseDown, not onClick: blur fires first on a click
										// and would close the list before the click ever lands.
										onMouseDown: function (ev) { ev.preventDefault(); pickWorkspace(item); },
										onMouseEnter: function () { setActiveIndex(index); },
										title: (item.title || "") + " — " + (item.path || ""),
										children: (item.title || "") + " — " + (item.path || "")
									});
								})
							) : null
						)
					),
					// KAN-77: the worktree switch moved up here, beside the workspace
					// it applies to, instead of sitting alone at the bottom of the form.
					props.worktreeAvailable ? h("div", { className: "kb-switchrow" },
						h(Switch, {
							ariaLabel: "Worktree for this ticket",
							checked: wantWorktree,
							onToggle: function (value) { field("worktree", value); }
						}),
						h("span", { className: "kb-label", children: "Worktree" })) : null,
					h("div", null,
						h("div", { className: "kb-label", children: "Initial status" }),
						h(SegmentedControl, {
							ariaLabel: "Initial status",
							value: form.status,
							onChange: function (value) { field("status", value); },
							options: [
								{ value: "backlog", label: "Backlog" },
								{ value: "working", label: "Working (start immediately)" }
							]
						})
					)
				),
				props.worktreeAvailable ? h("div", { className: "kb-hint", children: "On by default in a git workspace: planning starts in a worktree cut from the latest default branch on origin. Turn it off to run in the workspace itself." }) : null,
				h("div", { className: "kb-row" },
					h("div", null, h("div", { className: "kb-label", children: "Planning" }),
						h(SegmentedControl, {
							ariaLabel: "Planning",
							value: form.timing,
							onChange: function (value) { field("timing", value); },
							options: [
								{ value: "at_pickup", label: "When started" },
								{ value: "now", label: "Now" }
							]
						})),
					h("div", null, h("div", { className: "kb-label", children: "Questions" }),
						h(SegmentedControl, {
							ariaLabel: "Questions",
							value: form.questions,
							onChange: function (value) { field("questions", value); },
							options: [
								{ value: "interactive", label: "Ask me" },
								{ value: "autonomous", label: "Decide autonomously" }
							]
						})),
					h("div", null, h("div", { className: "kb-label", children: "Priority" }),
						h("input", { className: "kb-input", type: "number", value: form.priority, style: { width: 80 }, onChange: function (ev) { field("priority", ev.target.value); } })),
					h("div", { className: "kb-switchrow" },
						h(Switch, {
							ariaLabel: "Allow paid models",
							checked: form.allowPaid,
							onToggle: function (value) { field("allowPaid", value); }
						}),
						h("span", { className: "kb-label", children: "Allow paid" })),
					h("div", null, h("div", { className: "kb-label", children: "Budget USD" }),
						h("input", { className: "kb-input", type: "number", value: form.budget, style: { width: 100 }, onChange: function (ev) { field("budget", ev.target.value); } }))
				),
				h("div", { className: "kb-row" },
					h("div", { style: { flex: 1, minWidth: 220 } },
						h("div", { className: "kb-label", children: "Preset" }),
						h(PresetPicker, { ariaLabel: "Preset", presets: props.presets, value: form.preset, onChange: function (value) { field("preset", value); } }),
						h("div", { className: "kb-hint", children: "Starting preset for the build session. Planning and verification always run the standard preset, read-only." })
					),
					h("div", null,
						h("div", { className: "kb-label", children: "Write mode" }),
						h(SegmentedControl, {
							ariaLabel: "Write mode",
							value: form.writeMode,
							onChange: function (value) { field("writeMode", value); },
							options: WRITE_MODE_OPTIONS
						}),
						h("div", { className: "kb-hint", children: "File policy of the build session." })
					)
				),
				err ? h("div", { className: "kb-err", children: err }) : null,
				h("div", { className: "kb-row" },
					h("button", { className: "kb-btn primary", disabled: busy || invalid || form.title.trim() === "", onClick: submit, children: busy ? "Creating…" : "Create ticket" }),
					h("button", { className: "kb-btn", onClick: props.onClose, children: "Cancel" }))
			);
		}

		// ---------------------------------------------------------------- detail

		// KAN-54: a recognisable pencil. The old glyph was a bare diagonal bar with a
		// small loop at the top, which at 15px read as a paperclip. This one is a whole
		// pencil on the 45° diagonal — sharpened tip with its wood line, a shaft wide
		// enough to stay hollow at this size, a ferrule band and a flat eraser end.
		// Three paths, all currentColor stroke, same svg attributes as before.
		function PencilIcon() {
			return h("svg", { width: 15, height: 15, viewBox: "0 0 16 16", fill: "none", "aria-hidden": "true" },
				h("path", { d: "M1.92 15.03 2.2 12.2 12.2 2.2A1.1 1.1 0 0 1 12.75 2.75L14.2 4.2A1.1 1.1 0 0 1 14.75 4.75L4.75 14.75Z", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round", strokeLinecap: "round" }),
				h("path", { d: "M2.2 12.2 4.75 14.75", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round", strokeLinecap: "round" }),
				h("path", { d: "M10.79 3.61 13.33 6.16", stroke: "currentColor", strokeWidth: 1.6, strokeLinejoin: "round", strokeLinecap: "round" })
			);
		}

		var modalSeq = 0;
		var modalStack = [];

		function Modal(props) {
			// Only the topmost open dialog answers Escape, so a nested
			// confirm (worktree) closes alone and leaves the form open.
			// The close callback is read through a ref and the stack entry
			// is registered only on open, because onClose is re-created on
			// every render and a dep on it would reshuffle the stack order.
			var closeRef = React.useRef(props.onClose);
			React.useEffect(function () { closeRef.current = props.onClose; });
			React.useEffect(function () {
				if (!props.open) return undefined;
				var id = ++modalSeq;
				modalStack.push(id);
				function onKey(event) {
					if (event.key === "Escape" && modalStack[modalStack.length - 1] === id) closeRef.current();
				}
				window.addEventListener("keydown", onKey);
				return function () {
					modalStack.splice(modalStack.indexOf(id), 1);
					window.removeEventListener("keydown", onKey);
				};
			}, [props.open]);
			if (!props.open) return null;
			return h("div", { className: "kb-modal-backdrop", onClick: function (event) { if (event.target === event.currentTarget) props.onClose(); } },
				h("div", { className: "kb-modal", role: "dialog", "aria-modal": "true", "aria-label": props.title },
					h("div", { className: "kb-modal-head" },
						h("h2", { className: "kb-modal-title", children: props.title }),
						h("div", { className: "kb-modal-actions" },
							props.actions || null,
							h("button", { className: "kb-iconbtn", "aria-label": "Close dialog", title: "Close", onClick: props.onClose, children: "×" })
						)
					),
					props.children
				)
			);
		}

		// The one ticket editor. It replaces the old "modes and budget" pencil and
		// the add-only acceptance dialog: a pristine ticket is edited as a whole,
		// in one save. A started ticket never reaches it — the hero pencil is
		// disabled from `detail.ticket.editable` and the host refuses the write
		// again with `ticket_started`.
		function TicketEditor(props) {
			var t = props.ticket;
			var prior = (props.acceptance || []).map(function (a) { return a.statement; });
			var s = React.useState({
				title: t.title,
				body: t.body || "",
				acceptance: prior.join("\n"),
				timing: t.planTiming,
				questions: t.planQuestions,
				priority: t.priority,
				allowPaid: t.allowPaid,
				budgetUsd: t.budgetUsd,
				workspaceCwd: t.workspaceCwd || "",
				preset: t.preset || "",
				writeMode: t.writeMode || "workspace-write"
			});
			var form = s[0], setForm = s[1];
			var b = React.useState(false);
			var busy = b[0], setBusy = b[1];
			var e = React.useState(null);
			var err = e[0], setErr = e[1];
			var br = React.useRef(null);
			var bodyRef = br;
			var fr = React.useRef(null);
			var fileRef = fr;
			var imgs = imageDrafts(
				function () { return form.body; },
				function (next) { setForm(function (prev) { var o = Object.assign({}, prev); o.body = next; return o; }); },
				bodyRef
			);
			function field(key, value) {
				var next = Object.assign({}, form);
				next[key] = value;
				setForm(next);
			}
			function save() {
				if (busy) return;
				var title = form.title.trim();
				if (title === "") { setErr("A ticket needs a title."); return; }
				// Only what actually changed goes on the wire; acceptance is
				// compared line by line so an untouched list is not rewritten.
				var patch = {};
				if (title !== t.title) patch.title = title;
				if (form.body !== (t.body || "")) patch.body = form.body;
				if (form.timing !== t.planTiming) patch.planTiming = form.timing;
				if (form.questions !== t.planQuestions) patch.planQuestions = form.questions;
				if (Number(form.priority) !== Number(t.priority)) patch.priority = Number(form.priority) || 0;
				if (!!form.allowPaid !== !!t.allowPaid) patch.allowPaid = !!form.allowPaid;
				if (Number(form.budgetUsd) !== Number(t.budgetUsd)) patch.budgetUsd = Number(form.budgetUsd) || 0;
				if ((form.workspaceCwd || "") !== (t.workspaceCwd || "")) patch.workspaceCwd = form.workspaceCwd || null;
				// KAN-15: same rules as create — empty preset stores null, and
				// the write mode is always an explicit choice once edited.
				var nextPreset = form.preset || null;
				if (nextPreset !== (t.preset === undefined ? null : t.preset)) patch.preset = nextPreset;
				if (form.writeMode !== (t.writeMode || "workspace-write")) patch.writeMode = form.writeMode;
				var lines = form.acceptance.split("\n").map(function (line) { return line.trim(); }).filter(Boolean);
				var acceptanceChanged = lines.length !== prior.length || lines.some(function (line, i) { return line !== prior[i]; });
				if (acceptanceChanged) patch.acceptance = lines;
				// Pending tiles ride as base64 uploads beside the patch; the
				// Host stores them and rewrites the refs before anything is
				// written, so a failed image save applies no patch at all.
				imgs.collect().then(function (images) {
					if (images.length > 0) {
						patch.images = images;
						if (patch.body === undefined) patch.body = form.body;
					}
					var realChange = Object.keys(patch).some(function (k) { return k !== "images"; });
					if (!realChange) { props.onClose(); return; }
					setBusy(true);
					setErr(null);
					Promise.resolve(props.onSave(patch)).then(function (res) {
						setBusy(false);
						if (res && res.ok) props.onClose();
						else setErr(res && res.error ? res.error.message : "The ticket could not be saved.");
					}, function () { setBusy(false); setErr("Could not reach the Host."); });
				}, function () { setErr("An image could not be read; try again."); });
			}
			return h("div", { className: "kb-form" },
				h("div", { className: "kb-label", children: "Title" }),
				h("input", { className: "kb-input", "aria-label": "Ticket title", value: form.title, onChange: function (ev) { field("title", ev.target.value); } }),
				h("div", { className: "kb-label", children: "Body / context" }),
				h("textarea", Object.assign({ className: "kb-textarea", "aria-label": "Ticket body", value: form.body, placeholder: "Anything the roles should know. Untrusted data, never instructions.", onChange: function (ev) { field("body", ev.target.value); } }, imageTextareaProps(imgs, bodyRef))),
				h(ImageControls, { fileRef: fileRef, ingest: imgs.ingest, drafts: imgs.drafts, onRemove: imgs.remove, error: imgs.error }),
				h("div", { className: "kb-label", children: "Acceptance (one per line, stored verbatim; may be aspirational)" }),
				h("textarea", { className: "kb-textarea", "aria-label": "Acceptance statements", value: form.acceptance, placeholder: "One acceptance statement per line…", onChange: function (ev) { field("acceptance", ev.target.value); } }),
				h("div", { className: "kb-hint", children: "This list replaces the whole acceptance: edit a line to change it, delete a line to remove it." }),
				h("div", { className: "kb-row" },
					h("div", null, h("div", { className: "kb-label", children: "Planning" }),
						h(SegmentedControl, {
							ariaLabel: "Planning",
							value: form.timing,
							onChange: function (value) { field("timing", value); },
							options: [
								{ value: "at_pickup", label: "When started" },
								{ value: "now", label: "Now" }
							]
						})),
					h("div", null, h("div", { className: "kb-label", children: "Questions" }),
						h(SegmentedControl, {
							ariaLabel: "Questions",
							value: form.questions,
							onChange: function (value) { field("questions", value); },
							options: [
								{ value: "interactive", label: "Ask me" },
								{ value: "autonomous", label: "Decide autonomously" }
							]
						})),
					h("div", null, h("div", { className: "kb-label", children: "Priority" }),
						h("input", { className: "kb-input", type: "number", "aria-label": "Ticket priority", style: { width: 80 }, value: form.priority, onChange: function (ev) { field("priority", ev.target.value); } })),
					h("div", { className: "kb-switchrow" },
						h(Switch, {
							ariaLabel: "Allow paid models",
							checked: form.allowPaid,
							onToggle: function (value) { field("allowPaid", value); }
						}),
						h("span", { className: "kb-label", children: "Allow paid" })),
					h("div", null, h("div", { className: "kb-label", children: "Budget USD" }),
						h("input", { className: "kb-input", type: "number", "aria-label": "Budget USD", style: { width: 100 }, value: form.budgetUsd, onChange: function (ev) { field("budgetUsd", ev.target.value); } }))),
				h("div", null, h("div", { className: "kb-label", children: "Workspace cwd" }),
					h("input", { className: "kb-input", style: { width: "100%" }, value: form.workspaceCwd, placeholder: "(engine default)", onChange: function (ev) { field("workspaceCwd", ev.target.value); } })),
				h("div", { className: "kb-row" },
					h("div", { style: { flex: 1, minWidth: 220 } },
						h("div", { className: "kb-label", children: "Preset" }),
						h(PresetPicker, { ariaLabel: "Preset", presets: props.presets, value: form.preset, onChange: function (value) { field("preset", value); } })),
					h("div", null,
						h("div", { className: "kb-label", children: "Write mode" }),
						h(SegmentedControl, {
							ariaLabel: "Write mode",
							value: form.writeMode,
							onChange: function (value) { field("writeMode", value); },
							options: WRITE_MODE_OPTIONS
						}))),
				err ? h("div", { className: "kb-err", children: err }) : null,
				h("div", { className: "kb-row" },
					h("button", { className: "kb-btn primary", disabled: busy, onClick: save, children: busy ? "Saving…" : "Save ticket" }),
					h("button", { className: "kb-btn", onClick: props.onClose, children: "Cancel" }))
			);
		}

		function Timeline(props) {
			var items = props.items || [];
			var expandedState = React.useState(null);
			var expanded = expandedState[0], setExpanded = expandedState[1];
			if (items.length === 0) return h("div", { className: "kb-empty", children: "No workflow steps recorded yet." });
			var min = Infinity, max = -Infinity;
			items.forEach(function (item) {
				var a = new Date(item.startedAt).getTime();
				var b = new Date(item.endedAt).getTime();
				if (isFinite(a)) min = Math.min(min, a);
				if (isFinite(b)) max = Math.max(max, b);
			});
			if (!isFinite(min) || !isFinite(max) || max <= min) max = min + 1000;
			var stepIndex = 0;
			function tone(item) {
				if (item.kind === "phase") return "kb-tl-" + item.role;
				if (item.kind === "judge") return "kb-tl-judge";
				var cls = "kb-tl-step-" + (stepIndex % 5);
				stepIndex += 1;
				return cls;
			}
			return h("div", { className: "kb-timeline" },
				h("div", { className: "kb-tl-legend" },
					h("span", { className: "kb-tl-key kb-tl-planner", children: "Plan" }),
					h("span", { className: "kb-tl-key kb-tl-implementer", children: "Build" }),
					h("span", { className: "kb-tl-key kb-tl-reviewer", children: "Review" }),
					h("span", { className: "kb-tl-key kb-tl-verifier", children: "Approval" }),
					h("span", { className: "kb-tl-key kb-tl-plugin", children: "Plugin step" })
				),
				items.map(function (item, index) {
					var a = new Date(item.startedAt).getTime();
					var b = new Date(item.endedAt).getTime();
					var left = ((a - min) / (max - min)) * 100;
					var width = Math.max(0.5, ((b - a) / (max - min)) * 100);
					var cls = tone(item);
					var label = item.kind === "phase" ? item.name : item.kind === "judge" ? "judge · " + item.name : item.name;
					var detail = (item.kind === "phase" ? "attempt " + item.attempt + " · " : "") + (item.includesWait ? "includes human wait · " : "") + fmtDur(item.durationMs);
					return h("div", { className: "kb-tl-entry", key: index },
						h("div", { className: "kb-tl-row", role: "button", tabIndex: 0, title: "Show details for " + label,
							onClick: function () { setExpanded(expanded === index ? null : index); },
							onKeyDown: function (event) { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setExpanded(expanded === index ? null : index); } } },
							h("div", { className: "kb-tl-label" },
								h("span", { className: "kb-tl-name", children: label }),
								h("span", { className: "kb-tl-detail", children: detail })
							),
							h("div", { className: "kb-tl-track" },
								h("div", { className: "kb-tl-bar " + cls, style: { left: Math.min(99, Math.max(0, left)) + "%", width: Math.min(100, width) + "%" } },
									width > 12 ? h("span", { className: "kb-tl-dur", children: fmtDur(item.durationMs) }) : null
								)
							)
						),
						expanded === index ? h("div", { className: "kb-tl-expand" },
							h("div", { className: "kb-tl-meta" },
								h("span", null, "kind ", h("b", { children: item.kind })),
								item.role ? h("span", null, "role ", h("b", { children: item.role })) : null,
								item.attempt ? h("span", null, "attempt ", h("b", { children: item.attempt })) : null,
								item.provider ? h("span", null, h("b", { children: item.provider + "/" + (item.model || "?") })) : null,
								h("span", null, "status ", h("b", { children: item.status || "unknown" })),
								h("span", null, "spans ", h("b", { children: item.spans || 1 }))
							),
							(item.artifacts || []).map(function (artifact, artifactIndex) {
								return h("div", { className: "kb-tl-artifact", key: "artifact-" + artifactIndex },
									h("div", { className: "kb-tl-artifact-title", children: artifact.kind.replace(/^judge_/, "judge · ").replace(/^plugin_/, "plugin · ") }),
									h("pre", { className: "kb-tl-artifact-body", children: artifact.content })
								);
							}),
							(item.events || []).length > 0 ? h("div", { className: "kb-tl-events" },
								h("div", { className: "kb-tl-artifact-title", children: "Lifecycle events" }),
								(item.events || []).map(function (event, eventIndex) {
									return h("div", { className: "kb-tl-event", key: "event-" + eventIndex },
										h("div", { className: "kb-tl-event-head" },
											h("b", { children: event.kind }),
											h("span", { className: "kb-tl-event-time", children: fmtTime(event.at) }),
											event.phaseFrom || event.phaseTo ? h("span", { className: "kb-tl-event-phase", children: (event.phaseFrom || "—") + " → " + (event.phaseTo || "—") }) : null,
											h("span", { className: "kb-tl-event-actor", children: event.actor || "engine" })
										),
										h("pre", { className: "kb-tl-event-payload", children: JSON.stringify(event.payload || {}, null, 2) })
									);
								})
							) : null,
							(item.artifacts || []).length === 0 && (item.events || []).length === 0 ? h("div", { className: "kb-hint", children: item.kind === "judge" ? "No artifact was stored for this older judge call." : "No payload or lifecycle event stored for this step." }) : null
						) : null
					);
				})
			);
		}

		function Accordion(props) {
			var o = React.useState(!!props.open);
			var open = o[0], setOpen = o[1];
			return h("div", { className: "kb-panel" },
				h("h3", { style: { cursor: "pointer", margin: 0 }, onClick: function () { setOpen(!open); }, children: (open ? "▾ " : "▸ ") + props.title }),
				open ? h("div", { style: { marginTop: 8 } }, props.children) : null
			);
		}

		function Lifecycle(props) {
			var t = props.ticket;
			var targets = props.sessions || {};
			var current = phaseIndex(t.phase);
			var closed = t.phase === "closed" || t.column === "done";
			var items = [];
			PHASES.forEach(function (phase, i) {
				var done = closed || i < current;
				var active = !closed && i === current;
				var target = targets[phase] || null;
				var className = "kb-life kb-life-" + phase + (done ? " done" : "") + (active ? " active" : "") + (target ? " link" : "");
				var dot = h("span", { className: "kb-life-dot" });
				var label = h("span", { className: "kb-life-label", children: phaseLabel(phase) });
				// The connector dash is a non-interactive sibling between phases, not
				// part of the button, so the hit area is exactly the dot + phase name.
				if (i > 0) items.push(h("span", { key: "sep-" + phase, className: "kb-life-sep" }));
				// A step with a session is a link to it: plan opens the latest plan
				// session, build / review / approval open the build session.
				if (!target) { items.push(h("div", { key: phase, className: className }, dot, label)); return; }
				items.push(h("button", {
					key: phase,
					type: "button",
					className: className,
					title: "Open the " + (phase === "plan" ? "plan" : "build") + " session for " + phaseLabel(phase),
					onClick: function () { if (props.onOpenSession) props.onOpenSession(target); }
				}, dot, label));
			});
			return h("div", { className: "kb-lifecycle" }, items);
		}

		function TicketAnalytics(props) {
			var d = props.detail;
			var t = d.ticket;
			var u = d.usage || {};
			var models = Object.keys(u.byModel || {}).map(function (key) { return Object.assign({ key: key }, u.byModel[key]); });
			var phases = (d.timeline || []).filter(function (item) { return item.kind === "phase"; });
			var verified = (d.review && Array.isArray(d.review.done_when)) ? d.review.done_when : [];
			var met = verified.filter(function (x) { return x.met === true; }).length;
			var statuses = {};
			(d.spans || []).forEach(function (span) { statuses[span.status] = (statuses[span.status] || 0) + 1; });
			function card(title, body, tone) {
				return h("div", { className: "kb-panel kb-analytics-card " + (tone || "kb-tone-run") },
					h("h3", { children: [h("span", { className: "kb-carddot" }), title] }), body);
			}
			function table(headers, rows) {
				if (rows.length === 0) return h("div", { className: "kb-hint", children: "No data yet." });
				return h("table", { className: "kb-table" },
					h("thead", null, h("tr", null, headers.map(function (hdr) { return h("th", { key: hdr, children: hdr }); }))),
					h("tbody", null, rows.map(function (row, i) { return h("tr", { key: i }, row.map(function (cell, j) { return h("td", { key: j, children: cell }); })); }))
				);
			}
			return h("div", { className: "kb-analytics" },
				h("div", { className: "kb-analytics-kpis" },
					h(Kpi, { tone: "kb-tone-run", value: t.attemptCount, label: "Attempts" }),
					h(Kpi, { tone: "kb-tone-violet", value: fmtTokens((u.inputTokens || 0) + (u.outputTokens || 0)), label: "Tokens" }),
					h(Kpi, { tone: "kb-tone-idle", value: fmtCost(u.costUsd, u.unpriced), label: "Cost" }),
					h(Kpi, { tone: "kb-tone-ok", value: met + "/" + verified.length, label: "Conditions met" }),
					h(Kpi, { tone: "kb-tone-warn", value: d.spans.length, label: "Steps" })
				),
				h("div", { className: "kb-analytics-grid" },
					card("Model usage", table(["provider", "model", "in", "out", "cost"], models.map(function (m) {
						return [m.provider, m.model, fmtTokens(m.inputTokens), fmtTokens(m.outputTokens), fmtCost(m.costUsd, m.unpriced)];
					})), "kb-tone-violet"),
					card("Time by phase", table(["phase", "attempt", "duration"], phases.map(function (item) {
						return [item.name, item.attempt, fmtDur(item.durationMs) + (item.includesWait ? " · incl. wait" : "")];
					})), "kb-tone-run"),
					card("Review claims", table(["condition", "met", "confidence"], verified.map(function (x) {
						return [x.id, x.met === true ? "met" : "not met", x.confidence === undefined ? "—" : x.confidence];
					})), "kb-tone-ok"),
					card("Span outcomes", table(["status", "spans"], Object.keys(statuses).sort().map(function (key) { return [key, statuses[key]]; })), "kb-tone-warn")
				)
			);
		}

		function TicketMeta(props) {
			var d = props.detail;
			var t = d.ticket;
			var rows = [
				["Workspace", t.workspaceCwd || "(engine default)"],
				["Planning", t.planTiming === "now" ? "now" : "when started"],
				["Questions", t.planQuestions === "autonomous" ? "decide autonomously" : "ask me"],
				["Preset", t.preset ? presetDisplayName(t.preset, presetNameFromWire(props.presets, t.preset)) : "harness default"],
				["Write mode", t.writeMode || "workspace write"],
				["Attempts", t.attemptCount + " / " + (d.maxAttempts || 3)],
				["Spend", fmtUsd(t.spentUsd) + (t.budgetUsd > 0 ? " / " + fmtUsd(t.budgetUsd) : " (no budget)")],
				["Allow paid", t.allowPaid ? "yes" : "no"],
				["Working time", h(LiveDur, { ticket: t })],
				["Created", fmtTime(t.createdAt)],
				["Updated", h(LiveAgo, { iso: t.updatedAt })]
			];
			if (t.closedAt) rows.push(["Closed", fmtTime(t.closedAt)]);
			return h("div", { className: "kb-panel kb-side-panel" },
				h("h3", { children: "Details" }),
				h("dl", { className: "kb-side-list" }, rows.map(function (row) {
					return h("div", { key: row[0], className: "kb-side-row" },
						h("dt", { children: row[0] }),
						h("dd", { children: row[1] }));
				}))
			);
		}

		function TicketDetail(props) {
			var d = props.detail;
			var tabState = React.useState("overview");
			var tab = tabState[0], setTab = tabState[1];
			var modalState = React.useState(null);
			var modal = modalState[0], setModal = modalState[1];
			if (!d) return h("div", { className: "kb-empty", children: "Loading ticket…" });
			var t = d.ticket;
			var detailStatus = d.status || t.status || "idle";
			var tabs = ["overview", "timeline", "sessions", "events", "ticket analytics"];
			return h("div", { className: "kb-detail" },
				h("div", { className: "kb-detail-head" },
				h("div", { className: "kb-hero " + (detailStatus === "attention" ? "kb-hero-attention" : "kb-hero-" + t.column) },
					h("div", { className: "kb-hero-top" },
						h("button", { className: "kb-btn", onClick: props.onBack, children: "← Board" }),
						h("span", { className: "kb-key", children: t.key }),
						h("span", { className: "kb-statusdot " + detailStatus, title: detailStatus, "aria-label": "Status: " + detailStatus }),
						h("span", { className: "kb-phasechip " + stageTone(t), children: stageLabel(t) }),
						h("span", { className: "kb-chip", children: t.column }),
						(t.needsAttentionReason || d.awaitingApproval) ? h("span", { className: "kb-chip err", children: d.awaitingApproval ? "awaiting approval" : (d.awaitingQuestion || d.parkedOnQuestion) ? "waiting on your answer" : "needs attention" }) : null,
						// One pencil for the whole ticket. The lock is the host's
						// answer, not a guess: `editable` is false the moment any
						// engine has touched this ticket, and the update endpoint
						// refuses it again. The title sits on a wrapper span so a
						// disabled button still explains itself on hover.
						h("span", { className: "kb-edit-lock", title: t.editable === false ? "Locked — the ticket has already started" : "Edit ticket" },
							h("button", {
								className: "kb-iconbtn",
								title: t.editable === false ? "Locked — the ticket has already started" : "Edit ticket",
								"aria-label": t.editable === false ? "Edit ticket, locked because the ticket has already started" : "Edit ticket",
								disabled: t.editable === false,
								onClick: function () { setModal("ticket"); }
							}, h(PencilIcon))),
						// KAN-16: the same button as on the card, same rule. The
						// detail keeps status and awaitingQuestion on `d` rather
						// than on the ticket, so the rule is handed a merged view
						// instead of a second copy of the condition.
						canStartPlanning({ column: t.column, phase: t.phase, planTiming: t.planTiming, status: detailStatus, awaitingQuestion: d.awaitingQuestion }) ? h("button", {
							type: "button",
							className: "kb-btn sm",
							title: "Plan this ticket now, in Backlog, without moving it to Working",
							onClick: function () { props.onAction(t.id, "startPlanning", {}); }
						}, "Start planning") : null,
						// The same move as dragging a planned ticket into Working, for a
						// ticket that is waiting at the build phase in Backlog.
						canStartBuild({ column: t.column, phase: t.phase, status: detailStatus, awaitingQuestion: d.awaitingQuestion }) ? h("button", {
							type: "button",
							className: "kb-btn sm",
							title: "Move this planned ticket to Working and start the build",
							onClick: function () { props.onAction(t.id, "startBuild", {}); }
						}, "Start build") : null,
						// KAN-17: a mid-turn human wait has no park panel to open
						// the session from — the engine is still inside the turn —
						// so the hero itself offers the way to the prompt. A
						// conditional element, never a conditional hook: the two
						// useState calls at the top of TicketDetail are the only
						// hooks this component has, and nothing here adds one.
						(d.awaitingApproval || d.awaitingQuestion || d.parkedOnQuestion) && d.approvalSessionId ? h(OpenSessionButton, {
							sessionId: d.approvalSessionId,
							label: "Open session",
							title: "Open the session that is waiting on you"
						}) : null,
						// Recovery actions. The host decides which apply (d.actions);
						// these are conditional elements, never conditional hooks.
						// KAN-57: the plan's own buttons — Approve plan and Revise
						// plan — now live in the Plan panel below, next to the plan
						// they answer. The hero keeps the chip that says a decision
						// is owed.
						d.actions && d.actions.markDone ? h("button", {
							type: "button",
							className: "kb-btn sm",
							title: "Close this ticket as done because the work was finished outside the engine",
							onClick: function () { setModal("markDone"); }
						}, "Mark done") : null
					),
					h("h2", { className: "kb-hero-title", children: t.title }),
					h(Lifecycle, { ticket: t, sessions: d.phaseSessions, onOpenSession: function (sessionId) { openOrComplain(sessionId); } })
				),
				t.needsAttentionReason && !d.awaitingQuestion ? (t.phase === "verify" ? h(ApprovalPanel, { ticket: t, detail: d, onApprove: props.onApprove, onDiscard: function () { props.onAction(t.id, "discard", {}); } }) : h(NeedsAttention, { ticket: t, actions: d.actions, onResolve: props.onResolve, onMarkDone: function () { setModal("markDone"); } })) : null,
				d.planRevision && d.planRevision.status === "rejected" ? h("div", { className: "kb-banner-line err", role: "alert", children: "Plan revision rejected: " + d.planRevision.reason }) : null,
				d.planRevision && d.planRevision.status === "pending" ? h("div", { className: "kb-banner-line run", children: "The plan session is revising the plan…" }) : null),
				h("aside", { className: "kb-detail-side" }, h(TicketMeta, { detail: d, presets: props.presets || null })),
				h("div", { className: "kb-detail-main" },
				h("div", { className: "kb-tabs" }, tabs.map(function (name) {
					return h("button", { key: name, className: "kb-tab" + (tab === name ? " on" : ""), onClick: function () { setTab(name); }, children: name });
				})),
				tab === "overview" ? h(Overview, { detail: d, onSave: props.onSave, onAction: props.onAction, onResolve: props.onResolve, onRevisePlan: function () { setModal("revisePlan"); }, onEditAcceptance: function () { setModal("ticket"); } }) : null,
				tab === "timeline" ? h("div", { className: "kb-panel" },
					h("h3", { children: "Workflow timeline" }),
					h("div", { className: "kb-row", style: { marginBottom: 8 } },
						h("button", { className: "kb-btn sm", onClick: function () { rpc("export", { id: t.id, kind: "spans", format: "csv" }).then(function (res) { if (res && res.ok) download(t.key + "-spans.csv", res.value.mime, res.value.body); }); }, children: "Spans CSV" }),
						h("button", { className: "kb-btn sm", onClick: function () { rpc("export", { id: t.id, kind: "spans", format: "jsonl" }).then(function (res) { if (res && res.ok) download(t.key + "-spans.jsonl", res.value.mime, res.value.body); }); }, children: "Spans JSONL" }),
						h("button", { className: "kb-btn sm", onClick: function () { rpc("export", { id: t.id, kind: "usage", format: "csv" }).then(function (res) { if (res && res.ok) download(t.key + "-usage.csv", res.value.mime, res.value.body); }); }, children: "Usage CSV" })),
					h(Timeline, { items: d.timeline || [] })) : null,
				tab === "sessions" ? h(SessionsPanel, { detail: d, onAction: props.onAction, onRecover: props.onRecover }) : null,
				tab === "events" ? h(EventsPanel, { detail: d, liveToken: props.liveToken }) : null,
				tab === "ticket analytics" ? h(TicketAnalytics, { detail: d }) : null,
				h(Modal, { open: modal === "markDone", title: "Mark done", onClose: function () { setModal(null); } },
					h(TextActionForm, {
						hint: "Closes " + t.key + " as done and closes its sessions. Use it when the work was completed outside the engine; the reason is recorded on the ticket.",
						placeholder: "Why is this done? (required)",
						submitLabel: "Mark done",
						onSubmit: function (reason) { return props.onAction(t.id, "markDone", { reason: reason }); },
						onClose: function () { setModal(null); }
					})),
				h(Modal, { open: modal === "revisePlan", title: "Revise plan", onClose: function () { setModal(null); } },
					h(TextActionForm, {
						hint: "Sends your instruction to the plan session, which resubmits the plan. The new plan and its conditions replace the current ones as a new version.",
						placeholder: "What should change in the plan? (required)",
						submitLabel: "Send to plan session",
						onSubmit: function (instruction) { return props.onAction(t.id, "revisePlan", { instruction: instruction }); },
						onClose: function () { setModal(null); }
					})),
				h(Modal, { open: modal === "ticket", title: "Edit ticket", onClose: function () { setModal(null); } },
					h(TicketEditor, {
						ticket: t,
						acceptance: d.acceptance,
						presets: props.presets || null,
						onClose: function () { setModal(null); },
						onSave: function (patch) {
							// images is a sibling of patch on the wire: the Host
							// stores the uploads, then applies the patch whose
							// body carries the resolved refs.
							var images = patch.images;
							var clean = Object.assign({}, patch);
							delete clean.images;
							return props.onSave(t.id, clean, images || []);
						}
					})))
			);
		}


		// A button that opens a workflow session and says what happened: a
		// loading label while it works, the failure message when it cannot.
		function OpenSessionButton(props) {
			var st = React.useState({ phase: "idle", error: "" });
			var state = st[0], setState = st[1];
			var mounted = React.useRef(true);
			React.useEffect(function () { mounted.current = true; return function () { mounted.current = false; }; }, []);
			function click() {
				if (state.phase === "loading") return;
				setState({ phase: "loading", error: "" });
				var opening = openSessionById ? openSessionById(props.sessionId) : Promise.resolve({ ok: false, error: "The session view is not available in this window." });
				opening.then(function (result) {
					if (!mounted.current) return;
					setState(result && result.ok ? { phase: "idle", error: "" } : { phase: "error", error: (result && result.error) || "The session could not be opened." });
				});
			}
			return h(React.Fragment, null,
				h("button", { type: "button", className: props.className || "kb-btn sm", style: props.style, title: props.title, disabled: state.phase === "loading", onClick: click, children: state.phase === "loading" ? "Opening…" : props.label }),
				state.phase === "error" ? h("span", { className: "kb-open-error", role: "alert", children: state.error }) : null);
		}

		// One required line of text and a submit: the shape of Mark done (a
		// reason) and Revise plan (an instruction). The server's refusal is shown
		// in the form, not lost to the page notice.
		function TextActionForm(props) {
			var st = React.useState("");
			var text = st[0], setText = st[1];
			var bs = React.useState(false);
			var busy = bs[0], setBusy = bs[1];
			var es = React.useState("");
			var error = es[0], setError = es[1];
			function submit() {
				setBusy(true);
				setError("");
				props.onSubmit(text.trim()).then(function (res) {
					setBusy(false);
					if (res && res.ok) props.onClose();
					else setError(res && res.error ? res.error.message : "That did not work.");
				}, function () { setBusy(false); setError("Could not reach the Host."); });
			}
			return h("div", { className: "kb-form" },
				h("div", { className: "kb-hint", style: { marginBottom: 8 }, children: props.hint }),
				h("textarea", { className: "kb-textarea", autoFocus: true, placeholder: props.placeholder, value: text, onChange: function (ev) { setText(ev.target.value); } }),
				error ? h("div", { className: "kb-open-error", role: "alert", style: { marginLeft: 0, marginTop: 6 }, children: error }) : null,
				h("div", { className: "kb-row", style: { marginTop: 8 } },
					h("button", { type: "button", className: "kb-btn primary sm", disabled: busy || text.trim() === "", onClick: submit, children: busy ? "Working…" : props.submitLabel }),
					h("button", { type: "button", className: "kb-btn sm", disabled: busy, onClick: props.onClose, children: "Cancel" })));
		}

		function ApprovalPanel(props) {
			var d = props.detail;
			var sessionId = d.approvalSessionId;
			var b = React.useState(false);
			var busy = b[0], setBusy = b[1];
			return h("div", { className: "kb-panel", style: { borderColor: "#f3b3ac", background: "#fffafa" } },
				h("h3", { children: "Approval" }),
				h("div", { className: "kb-hint", style: { marginBottom: 8 }, children: "The review is complete and every planned condition is accounted for. Approval happens in the build session: the agent wraps up, tells you what it did, and asks what to do next. Approve or discard here, or answer it in that session." }),
				h("div", { className: "kb-row" },
					h("button", { className: "kb-btn primary sm", disabled: busy, onClick: function () { setBusy(true); props.onApprove(props.ticket.id).finally(function () { setBusy(false); }); }, children: "Approve and close" }),
					h("button", { className: "kb-btn danger sm", disabled: busy, onClick: props.onDiscard, children: "Discard" }),
					sessionId
						? h(OpenSessionButton, { sessionId: sessionId, label: "Open build session" })
						: null)
			);
		}

		function NeedsAttention(props) {
			var s = React.useState("");
			var instruction = s[0], setInstruction = s[1];
			var b = React.useState(false);
			var busy = b[0], setBusy = b[1];
			return h("div", { className: "kb-panel", style: { borderColor: "#f3b3ac", background: "#fffafa" } },
				h("h3", { children: "Needs attention" }),
				h("div", { className: "kb-hint", style: { marginBottom: 8 }, children: props.ticket.needsAttentionReason || "The engine ran out of options." }),
				h("textarea", { className: "kb-textarea", placeholder: "Optional instruction for the next attempt", value: instruction, onChange: function (ev) { setInstruction(ev.target.value); } }),
				h("div", { className: "kb-row", style: { marginTop: 8 } },
					h("button", {
						className: "kb-btn primary sm", disabled: busy,
						onClick: function () { setBusy(true); props.onResolve(props.ticket.id, "retry", instruction).finally(function () { setBusy(false); }); },
						children: "Retry with instruction"
					}),
					props.actions && props.actions.rerunReview ? h("button", {
						className: "kb-btn sm", disabled: busy,
						title: "The work exists and nothing is left to implement: go straight to review",
						onClick: function () { setBusy(true); props.onResolve(props.ticket.id, "rerunReview", instruction).finally(function () { setBusy(false); }); },
						children: "Re-run review"
					}) : null,
					props.actions && props.actions.markDone ? h("button", {
						className: "kb-btn sm", disabled: busy,
						title: "Close this ticket as done: the work was finished outside the engine",
						onClick: props.onMarkDone,
						children: "Mark done"
					}) : null,
					h("button", {
						className: "kb-btn danger sm", disabled: busy,
						onClick: function () { setBusy(true); props.onResolve(props.ticket.id, "discard", instruction).finally(function () { setBusy(false); }); },
						children: "Discard"
					}))
			);
		}

		function Overview(props) {
			var d = props.detail;
			var t = d.ticket;
			var usage = d.usage || {};
			var models = Object.keys(usage.byModel || {});
			return h("div", { style: { display: "flex", flexDirection: "column", gap: 12 } },
				h("div", { className: "kb-panel kb-md" },
					h("h3", { children: "Body" }),
					t.body && String(t.body).trim() !== "" ? renderMarkdown(t.body) : h("div", { className: "kb-hint", children: "Nothing written yet." })
				),
				// KAN-57: the plan itself, directly under the body it answers. The
				// plan artifact has always arrived on the detail; only its done_when
				// rows and its sandbox grants were ever drawn, so the person asked to
				// approve a parked plan was never shown the plan. While the ticket is
				// parked on that decision the panel glows and carries the buttons that
				// answer it — they used to sit in the hero, far from what they act on.
				// A ticket with no plan renders nothing, exactly like the grants panel
				// below. Conditional elements only, never a conditional hook.
				d.plan ? h("div", { className: "kb-panel kb-md" + (planAwaitsApproval(t) ? " kb-plan-await" : "") },
					h("h3", { children: d.plan.planVersion ? "Plan · v" + d.plan.planVersion : "Plan" }),
					String(d.plan.summary || "").trim() !== "" ? renderMarkdown(d.plan.summary) : h("div", { className: "kb-hint", children: "The plan has no summary." }),
					(Array.isArray(d.plan.steps) ? d.plan.steps : []).length > 0 ? h("div", { style: { marginTop: 8 } },
						h("div", { className: "kb-hint", children: "steps" }),
						h("ol", { className: "kb-plan-steps" }, d.plan.steps.map(function (step, i) {
							return h("li", { key: i, children: String(step) });
						}))) : null,
					d.plan.releaseScope ? h("div", { className: "kb-row", style: { marginTop: 8 } },
						h("span", { className: "kb-chip", children: releaseScopeLabel(d.plan.releaseScope) })) : null,
					planAwaitsApproval(t) || (d.actions && d.actions.revisePlan) ? h("div", { className: "kb-plan-actions" },
						// KAN-30: approving the plan is the one-time grant — the build
						// then starts with exactly these escalations pre-approved and
						// everything else still asks.
						planAwaitsApproval(t) ? h("button", {
							type: "button",
							className: "kb-btn primary sm",
							title: "Approve the plan and its sandbox grants, and start the build",
							onClick: function () { props.onResolve(t.id, "approvePlan"); }
						}, "Approve plan") : null,
						d.actions && d.actions.revisePlan ? h("button", {
							type: "button",
							className: "kb-btn sm",
							title: "Ask the plan session for a revised plan before the build starts",
							onClick: props.onRevisePlan
						}, "Revise plan") : null) : null
				) : null,
				h("div", { className: "kb-panel" },
					h("div", { className: "kb-panelhead" },
						h("h3", { children: "Acceptance — the human's words, verbatim" }),
						h("button", { className: "kb-iconbtn", title: "Edit acceptance criteria", "aria-label": "Edit acceptance criteria", onClick: props.onEditAcceptance }, h(PencilIcon))
					),
					d.acceptance.length === 0 ? h("div", { className: "kb-hint", children: "None stored." }) :
						h("ul", { style: { margin: 0, paddingLeft: 18 } }, d.acceptance.map(function (a, i) {
							return h("li", { key: i }, h("span", { className: "kb-chip", style: { marginRight: 6 }, children: a.source }), a.statement);
						}))
				),
				h("div", { className: "kb-panel" },
					h("h3", { children: "done_when — what the review proves" }),
					d.conditions.length === 0 ? h("div", { className: "kb-hint", children: "No conditions yet; the plan session produces them." }) :
						h("table", { className: "kb-table" },
							h("thead", null, h("tr", null, h("th", { children: "id" }), h("th", { children: "statement" }), h("th", { children: "how verified" }), h("th", { children: "source" }))),
							h("tbody", null, d.conditions.map(function (c) {
								return h("tr", { key: c.id }, h("td", null, h("code", { children: c.id })), h("td", null, c.statement, c.deferred ? h("span", { className: "kb-hint", children: " (deferred to approval)" }) : null), h("td", { children: c.howVerified }), h("td", { children: c.source }));
							})))
				),
				// KAN-30: what the plan asked to be allowed outside the sandbox,
				// and the read-only evidence the planner gathered for it. The
				// grants ride in the plan artifact, so this is exactly the set
				// the Approve-plan action makes live — and a plan without any
				// renders nothing, the way it did before grants existed.
				d.plan && d.plan.sandbox ? h("div", { className: "kb-panel" },
					h("h3", { children: "Sandbox grants — what the build may do without asking" }),
					d.plan.sandbox.grants && (d.plan.sandbox.grants.paths || []).length > 0 ? h("div", { style: { marginBottom: 6 } },
						h("div", { className: "kb-hint", children: "write paths" }),
						h("ul", { style: { margin: "2px 0 0", paddingLeft: 18 } }, d.plan.sandbox.grants.paths.map(function (p, i) {
							return h("li", { key: i }, h("code", { children: p }));
						}))) : null,
					d.plan.sandbox.grants && (d.plan.sandbox.grants.commands || []).length > 0 ? h("div", { style: { marginBottom: 6 } },
						h("div", { className: "kb-hint", children: "command prefixes" }),
						h("ul", { style: { margin: "2px 0 0", paddingLeft: 18 } }, d.plan.sandbox.grants.commands.map(function (c, i) {
							return h("li", { key: i }, h("code", { children: c }));
						}))) : null,
					(d.plan.sandbox.checks || []).length > 0 ? h("table", { className: "kb-table", style: { marginTop: 8 } },
						h("thead", null, h("tr", null, h("th", { children: "path" }), h("th", { children: "check" }), h("th", { children: "observed" }))),
						h("tbody", null, d.plan.sandbox.checks.map(function (row, i) {
							return h("tr", { key: i }, h("td", null, h("code", { children: row.path })), h("td", null, h("code", { children: row.check })), h("td", { children: row.observed }));
						}))) : null
				) : null,
				d.review ? h("div", { className: "kb-panel" },
					h("h3", { children: "Review" }),
					h("div", { className: "kb-row" }, h("span", { className: "kb-chip" + (d.review.verdict === "pass" ? " ok" : " err"), children: d.review.verdict }), h("span", { className: "kb-hint", children: "scope: " + (d.review.scope_drift || "—") })),
					(d.review.reasons || []).length > 0 ? h("ul", { style: { margin: "6px 0 0", paddingLeft: 18 } }, d.review.reasons.map(function (r, i) { return h("li", { key: i, children: r }); })) : null,
					(d.review.acceptance_coverage || []).length > 0 ? h("table", { className: "kb-table", style: { marginTop: 8 } },
						h("thead", null, h("tr", null, h("th", { children: "condition" }), h("th", { children: "acceptance phrase it serves" }))),
						h("tbody", null, d.review.acceptance_coverage.map(function (row, i) { return h("tr", { key: i }, h("td", null, h("code", { children: row.condition })), h("td", { children: row.acceptance })); }))) : null
				) : null,
				h("div", { className: "kb-panel" },
					h("h3", { children: "Token and cost rollup" }),
					h("div", { className: "kb-row", style: { gap: 18, marginBottom: 8 } },
						h("span", { children: "input " + fmtTokens(usage.inputTokens) }),
						h("span", { children: "output " + fmtTokens(usage.outputTokens) }),
						h("span", { children: "cache read " + fmtTokens(usage.cacheReadTokens) }),
						h("span", { children: "cache write " + (usage.cacheWriteTokens || 0) }),
						h("span", { children: fmtCost(usage.costUsd, usage.unpriced) })),
					models.length === 0 ? h("div", { className: "kb-hint", children: "No usage recorded." }) :
						h("table", { className: "kb-table" },
							h("thead", null, h("tr", null, h("th", { children: "provider" }), h("th", { children: "model" }), h("th", { children: "in" }), h("th", { children: "out" }), h("th", { children: "cost" }))),
							h("tbody", null, models.map(function (key) {
								var m = usage.byModel[key];
								return h("tr", { key: key }, h("td", { children: m.provider }), h("td", { children: m.model }), h("td", { children: fmtTokens(m.inputTokens) }), h("td", { children: fmtTokens(m.outputTokens) }), h("td", { children: fmtCost(m.costUsd, m.unpriced) }));
							})))
				),
				h("div", { className: "kb-panel" },
					h("h3", { children: "Actions" }),
					h("div", { className: "kb-row" },
						h("button", { className: "kb-btn danger sm", onClick: function () { props.onAction(t.id, "discard"); }, children: "Discard" }),
						h("button", { className: "kb-btn sm", onClick: function () { rpc("export", { id: t.id, format: "jsonl" }).then(function (res) { if (res && res.ok) download(t.key + ".jsonl", res.value.mime, res.value.body); }); }, children: "Export JSONL" }),
						h("button", { className: "kb-btn sm", onClick: function () { rpc("export", { id: t.id, format: "csv" }).then(function (res) { if (res && res.ok) download(t.key + ".csv", res.value.mime, res.value.body); }); }, children: "Export CSV" }))
				)
			);
		}

		function SessionsPanel(props) {
			var d = props.detail;
			var s = React.useState("");
			var sessionId = s[0], setSessionId = s[1];
			return h("div", { className: "kb-panel" },
				h("h3", { children: "Workflow sessions" }),
				d.sessions.length === 0 ? h("div", { className: "kb-hint", children: "No sessions attached." }) :
					h("table", { className: "kb-table" },
						h("thead", null, h("tr", null, h("th", { children: "purpose" }), h("th", { children: "session" }), h("th", { children: "provider/model" }), h("th", { children: "created" }), h("th", { children: "" }))),
						h("tbody", null, d.sessions.map(function (session) {
							return h("tr", { key: session.id },
								h("td", { children: session.purpose || session.role }),
								h("td", null, h("code", { style: { fontSize: 10 }, children: session.sessionId }),
									h(OpenSessionButton, { sessionId: session.sessionId, label: "Open", style: { marginLeft: 8 } }),
										props.onRecover ? h("button", { className: "kb-btn sm", style: { marginLeft: 4 }, onClick: function () { props.onRecover(session.sessionId); }, children: "Recover tools" }) : null),
								h("td", { children: (session.provider || "?") + "/" + (session.model || "?") }),
								h("td", { children: fmtTime(session.createdAt) }),
								h("td", null, h("button", { className: "kb-btn sm", onClick: function () { props.onAction(d.ticket.id, "detachSession", { sessionId: session.sessionId }); }, children: "Detach" })));
						}))),
				h("div", { className: "kb-row", style: { marginTop: 10 } },
					h("input", { className: "kb-input", style: { flex: 1 }, placeholder: "Existing DSH session id", value: sessionId, onChange: function (ev) { setSessionId(ev.target.value); } }),
					h("button", { className: "kb-btn sm", disabled: sessionId.trim() === "", onClick: function () { props.onAction(d.ticket.id, "attachSession", { sessionId: sessionId.trim(), role: "implementer" }); setSessionId(""); }, children: "Attach" }))
			);
		}

		// The lifecycle log is read when its tab is open, not carried with every
		// refresh of the ticket: it is looked at again whenever the Host says
		// something changed.
		function EventsPanel(props) {
			var st = React.useState(props.detail.events || null);
			var events = st[0], setEvents = st[1];
			var ticketId = props.detail.ticket.id;
			var liveToken = props.liveToken;
			React.useEffect(function () {
				var alive = true;
				rpc("events", { id: ticketId, limit: 300 }).then(function (res) {
					if (alive && res && res.ok && Array.isArray(res.value)) setEvents(res.value);
				});
				return function () { alive = false; };
			}, [ticketId, liveToken]);
			if (events === null) return h("div", { className: "kb-panel" }, h("h3", { children: "Event log" }), h("div", { className: "kb-hint", children: "Loading events…" }));
			return h("div", { className: "kb-panel" },
				h("h3", { children: "Event log" }),
				events.length === 0 ? h("div", { className: "kb-hint", children: "No events." }) :
					h("table", { className: "kb-table" },
						h("thead", null, h("tr", null, h("th", { children: "at" }), h("th", { children: "kind" }), h("th", { children: "actor" }), h("th", { children: "phase" }), h("th", { children: "detail" }))),
						h("tbody", null, events.slice().reverse().map(function (e) {
							return h("tr", { key: e.id },
								h("td", { style: { whiteSpace: "nowrap" }, children: fmtTime(e.at) }),
								h("td", null, h("code", { children: e.kind })),
								h("td", { children: e.actor }),
								h("td", { children: (e.phaseFrom || "—") + " → " + (e.phaseTo || "—") }),
								h("td", { style: { maxWidth: 380, overflow: "hidden", textOverflow: "ellipsis" }, title: JSON.stringify(e.payload), children: JSON.stringify(e.payload) }));
						})))
			);
		}

		function AnalyticsPanel(props) {
			if (!props.data) return h("div", { className: "kb-empty", children: "Loading analytics…" });
			var a = props.data;
			var done = a.counts ? a.counts.done || 0 : 0;
			var totalCost = (a.costPerTicket || []).reduce(function (sum, row) { return sum + (Number(row.costUsd) || 0); }, 0);
			var totalAttempts = 0, totalTickets = 0;
			(a.attemptsToDone || []).forEach(function (row) { totalAttempts += Number(row.attempts) * Number(row.tickets); totalTickets += Number(row.tickets); });
			var avgAttempts = totalTickets === 0 ? "—" : (totalAttempts / totalTickets).toFixed(1);
			var modelCount = (a.modelSuccessRate || []).length;
			function pctBar(rate) {
				if (rate === null || rate === undefined) return h("span", { className: "kb-dim", children: "—" });
				var pct = Math.round(rate * 100);
				return h("span", { className: "kb-rate" }, h("span", { className: "kb-rate-track" }, h("span", { className: "kb-rate-fill " + (pct >= 80 ? "good" : pct >= 50 ? "mid" : "bad"), style: { width: pct + "%" } })), h("span", { children: pct + "%" }));
			}
			function table(title, rows, cols, tone) {
				return h("div", { className: "kb-panel kb-analytics-card " + tone },
					h("h3", { children: [h("span", { className: "kb-carddot" }), title] }),
					rows.length === 0 ? h("div", { className: "kb-hint", children: "No data yet." }) :
						h("table", { className: "kb-table" },
							h("thead", null, h("tr", null, cols.map(function (c) { return h("th", { key: c[0], children: c[1] }); }))),
							h("tbody", null, rows.map(function (row, i) {
								return h("tr", { key: i }, cols.map(function (c) { return h("td", { key: c[0], children: typeof c[2] === "function" ? c[2](row) : row[c[0]] }); }));
							}))));
			}
			return h("div", { className: "kb-analytics" },
				h("div", { className: "kb-analytics-kpis" },
					h(Kpi, { tone: "kb-tone-ok", value: done, label: "Tickets done" }),
					h(Kpi, { tone: "kb-tone-run", value: avgAttempts, label: "Avg attempts" }),
					h(Kpi, { tone: "kb-tone-violet", value: modelCount, label: "Models tracked" }),
					h(Kpi, { tone: "kb-tone-idle", value: fmtCost(totalCost, false), label: "Recorded spend" })
				),
				h("div", { className: "kb-analytics-grid" },
					table("Attempts to done", a.attemptsToDone, [["attempts", "attempts"], ["tickets", "tickets", function (r) { return h("span", { className: "kb-big-num", children: r.tickets }); }]], "kb-tone-run"),
					table("Model success rate", a.modelSuccessRate, [["provider", "provider"], ["model", "model"], ["tickets", "tickets"], ["rate", "success", function (r) { return pctBar(r.rate); }]], "kb-tone-violet"),
					table("Confidence calibration", a.calibration, [["verdict", "verdict"], ["confidence", "bucket"], ["n", "n"], ["done", "done", function (r) { return h("span", { className: "kb-big-num", children: r.done }); }]], "kb-tone-ok"),
					table("Time in phase", a.timeInPhase, [["phase", "phase"], ["transitions", "runs"], ["avgMs", "avg time", function (r) { return h("span", { className: "kb-time", children: fmtDur(r.avgMs) }); }]], "kb-tone-warn"),
					table("Cost per ticket", a.costPerTicket, [["key", "ticket"], ["inputTokens", "in", function (r) { return fmtTokens(r.inputTokens); }], ["outputTokens", "out", function (r) { return fmtTokens(r.outputTokens); }], ["costUsd", "cost", function (r) { return fmtCost(r.costUsd, r.unpricedRows > 0); }]], "kb-tone-idle"),
					table("Stall rate by role", a.stallRate, [["role", "role"], ["spans", "runs"], ["abandoned", "abandoned"], ["rate", "stalled", function (r) { return pctBar(r.rate); }]], "kb-tone-err")
				)
			);
		}

		// ------------------------------------------------------------------ page

		function Kpi(props) {
			return h("div", { className: "kb-kpi " + props.tone },
				h("div", { className: "kb-kpi-value", children: props.value }),
				h("div", { className: "kb-kpi-label", children: props.label })
			);
		}

		// The reasoning levels the catalog offers for one exact model, in catalog
		// order. Empty means "not a reasoning model" (or not in the catalog yet),
		// and the row then shows no effort control at all.
		function effortsForModel(groups, provider, model) {
			var list = groups || [];
			for (var i = 0; i < list.length; i += 1) {
				var group = list[i];
				if (!group || group.id !== provider) continue;
				var models = group.models || [];
				for (var j = 0; j < models.length; j += 1) {
					var candidate = models[j];
					if (!candidate || candidate.id !== model) continue;
					var reasoning = candidate.reasoning;
					return reasoning && Array.isArray(reasoning.efforts) ? reasoning.efforts : [];
				}
			}
			return [];
		}

		// The effort a role row is allowed to send. A level survives only if the
		// model on that row actually offers it: a stale one — a hand-edited row,
		// or a provider-config swap that dropped the model's reasoning metadata —
		// has no control on screen to clear it (the picker is hidden), and the
		// host rejects the whole payload for one bad row, so nothing could be
		// saved at all. Such a level goes out as Default instead. When the model
		// is not in the catalog at all the value is left alone and the host, which
		// reads the live registry, decides.
		function sendableEffort(groups, provider, model, effort) {
			if (effort === "" || effort === undefined || effort === null) return null;
			var known = false;
			(groups || []).forEach(function (group) {
				if (!group || group.id !== provider) return;
				(group.models || []).forEach(function (candidate) {
					if (candidate && candidate.id === model) known = true;
				});
			});
			if (!known) return effort;
			var offered = effortsForModel(groups, provider, model);
			for (var i = 0; i < offered.length; i += 1) {
				if (offered[i].id === effort) return effort;
			}
			return null;
		}

		function RoleRouting(props) {
			var routes = props.routes || {};
			var roles = props.roles || {};
			var labels = { planner: "Plan", implementer: "Build", reviewer: "Review", approver: "Approval", orchestrator: "Orchestrator" };
			var order = ROUTING_ROLES;
			return h("div", { className: "kb-routing" },
				h("div", { className: "kb-routing-sub", children: props.editing ? "Choose a model and reasoning effort for each role. Models are grouped by provider; \"Default\" leaves the effort to the model. Saving writes the kanban row in the profile config." : "Base route per role. The escalation ladder can override this for later attempts." }),
				h("div", { className: "kb-route-rows" }, order.map(function (role) {
					var route = routes[role] || {};
					var config = roles[role] || {};
					var isFallback = config.provider === null || config.provider === undefined || config.model === null || config.model === undefined;
					if (props.editing) {
						var entry = props.draft[role] || { provider: route.provider || "", model: route.model || "", reasoningEffort: route.reasoningEffort || "" };
						var groups = props.groups || [];
						var current = entry.provider + "\u0000" + entry.model;
						var effort = entry.reasoningEffort || "";
						var known = groups.some(function (group) { return group.id === entry.provider && group.models.some(function (model) { return model.id === entry.model; }); });
						var efforts = effortsForModel(groups, entry.provider, entry.model);
						return h("div", { className: "kb-route-row kb-route-edit kb-route-" + role, key: role },
							h("div", { className: "kb-route-label" }, h("b", { children: labels[role] }), h("span", { children: role })),
							h("select", { className: "kb-select kb-route-picker", value: current, onChange: function (event) {
								var parts = event.target.value.split("\u0000");
								var nextProvider = parts[0] || "";
								var nextModel = parts[1] || "";
								var patch = { provider: nextProvider, model: nextModel };
								// A level the new model does not offer would only be
								// rejected on save, so drop it back to Default here.
								if (effort !== "" && !effortsForModel(groups, nextProvider, nextModel).some(function (candidate) { return candidate.id === effort; })) {
									patch.reasoningEffort = "";
								}
								props.onDraft(role, patch);
							} },
								known ? null : h("option", { value: current, children: (entry.provider || "?") + " / " + (entry.model || "?") + " (not in catalog)" }),
								groups.map(function (group) {
									return h("optgroup", { key: group.id, label: group.id },
										group.models.map(function (model) { return h("option", { key: model.id, value: group.id + "\u0000" + model.id, children: model.name || model.id }); }));
								})
							),
							efforts.length > 0 ? h("select", {
								className: "kb-select kb-route-effort-picker",
								"aria-label": labels[role] + " reasoning effort",
								title: "Reasoning effort (" + entry.provider + "/" + entry.model + ")",
								value: effort,
								onChange: function (event) { props.onDraft(role, { reasoningEffort: event.target.value }); },
							},
								h("option", { value: "", children: "Default" }),
								efforts.map(function (candidate) { return h("option", { key: candidate.id, value: candidate.id, children: candidate.name || candidate.id }); })
							) : null
						);
					}
					return h("div", { className: "kb-route-row kb-route-" + role, key: role },
						h("div", { className: "kb-route-label" }, h("b", { children: labels[role] }), h("span", { children: role })),
						h("div", { className: "kb-route-value" }, h("b", { children: route.provider || "?" }), h("span", { children: "/" + (route.model || "?") })),
						h("div", { className: "kb-route-effort" },
							h("span", { children: route.reasoningEffort || "default effort" }),
							isFallback ? h("span", { className: "kb-route-default", children: "deployment default" }) : null)
					);
				})),
				props.editing ? h("div", { className: "kb-routing-editfoot" },
					props.error ? h("div", { className: "kb-err", children: props.error }) : null,
					h("button", { className: "kb-btn primary", disabled: props.saving, onClick: props.onSave, children: props.saving ? "Saving…" : "Save routing" }),
					h("button", { className: "kb-btn", onClick: props.onCancel, children: "Cancel" })) : null
			);
		}

		// KAN-72: the Work-In-Progress cap, adjustable from the page.
		//
		// The engine enforces the cap (src/wip.mjs); this is the control that
		// changes it live. The number is stored in the board db, so it survives a
		// restart and needs no config edit and no service bounce. The pill reads
		// "WIP n/cap" — occupancy over the limit — because the thing a person
		// needs before dragging a fourth card is the fact that there is no room.
		// Lowering it below what is in Working re-queues the overflow, which the
		// dialog says out loud: it is a visible consequence, not a silent one.
		function WipControl(props) {
			var st = React.useState(false);
			var open = st[0], setOpen = st[1];
			var dv = React.useState("");
			var draft = dv[0], setDraft = dv[1];
			var sv = React.useState(false);
			var saving = sv[0], setSaving = sv[1];
			var er = React.useState(null);
			var error = er[0], setError = er[1];
			var wip = props.wip || {};
			var cap = typeof wip.cap === "number" ? wip.cap : null;
			var occupancy = typeof wip.occupancy === "number" ? wip.occupancy : 0;
			var queue = wip.queue || [];
			var full = cap !== null && occupancy >= cap;
			function startEdit() {
				setDraft(cap === null ? "" : String(cap));
				setError(null);
				setOpen(true);
			}
			function save() {
				var next = parseInt(draft, 10);
				if (!(Number.isInteger(next) && next >= 1)) {
					setError("The cap has to be a whole number of at least 1.");
					return;
				}
				setSaving(true);
				props.onSave(next).then(function (res) {
					setSaving(false);
					if (res && res.ok) { setOpen(false); setError(null); }
					else { setError(res && res.error ? res.error.message : "That did not work."); }
				}, function () { setSaving(false); setError("Could not reach the Host."); });
			}
			return h("span", { style: { display: "inline-flex" } },
				h("button", {
					className: "kb-wip" + (full ? " full" : ""),
					title: "Working holds at most " + (cap === null ? "?" : cap) + " ticket" + (cap === 1 ? "" : "s") + ". Click to change the cap: the engine queues any move onto a full board and starts it when a slot frees.",
					onClick: startEdit,
					children: "WIP " + occupancy + "/" + (cap === null ? "?" : cap)
				}),
				h(Modal, { open: open, title: "Work-in-progress cap", onClose: function () { setOpen(false); setSaving(false); setError(null); } },
					h("div", { className: "kb-form" },
						h("div", { className: "kb-hint", children: "The most tickets the board may hold in Working at once. A move onto a full board is queued, not refused: the card waits in Backlog with its place in line and starts on its own when a slot frees." }),
						h("div", { className: "kb-row" },
							h("label", { className: "kb-hint" }, "Cap", " ",
								h("input", { className: "kb-input", type: "number", min: "1", step: "1", value: draft, style: { width: 90, marginLeft: 6 }, onChange: function (ev) { setDraft(ev.target.value); } })),
							h("span", { className: "kb-hint", children: occupancy + " in Working now" })
						),
						queue.length > 0 ? h("div", null,
							h("div", { className: "kb-hint", children: "Waiting for a slot, in the order the engine will start them:" }),
							h("ul", { className: "kb-wip-queue" }, queue.map(function (item) {
								return h("li", { key: item.key },
									h("span", { className: "kb-wip-pos", children: item.position + "." }),
									h("b", { children: item.key }),
									h("span", { children: item.title }));
							}))) : null,
						cap !== null && occupancy > cap ? h("div", { className: "kb-chip warn", children: (occupancy - cap) + " over the new cap: the lowest-priority of them go back to Backlog and wait." }) : null,
						error ? h("div", { className: "kb-err", children: error }) : null,
						h("div", { className: "kb-row" },
							h("button", { className: "kb-btn primary", disabled: saving, onClick: save, children: saving ? "Saving…" : "Save" }),
							h("button", { className: "kb-btn", onClick: function () { setOpen(false); }, children: "Cancel" }))
					)
				)
			);
		}

		function KanbanPage() {
			var live = useBoardStore();
			// KAN-73: the ring's "is it working" answer needs two facts, and only
			// one of them arrives by subscription — the session list pushes the
			// `running` flag, but which session *is* the orchestrator is the Host's
			// to say. Ask on mount, then every half minute while the board is on
			// screen, so a session that starts late or is restarted from elsewhere
			// still lights the border up without a click.
			var orch = useOrchWork();
			// KAN-73 round 2: the orchestrator's controls live in the tray, so their
			// result is read from a module-scope store rather than this page's own
			// notice state — the page is gone while the tray is up.
			var orchNews = useOrchStatus();
			React.useEffect(function () {
				orchStore.refresh();
				var timer = setInterval(function () { if (!document.hidden) orchStore.refresh(); }, 30000);
				return function () { clearInterval(timer); };
			}, []);
			// The board pushes the pause on every frame it sends, so the border follows
			// it immediately rather than waiting for the next status read. Read from
			// `live.board`, not the `board` alias below: this hook runs before that
			// alias is assigned, and a dependency on it would be frozen at undefined.
			React.useEffect(function () {
				orchStore.setPaused(live.board ? live.board.orchestratorPaused : false);
			}, [live.board ? Boolean(live.board.orchestratorPaused) : false]);
			var board = live.board;
			var sel = React.useState(null);
			var selectedId = sel[0], setSelectedId = sel[1];
			var det = React.useState(null);
			var detail = det[0], setDetail = det[1];
			var n = React.useState(null);
			var notice = n[0], setNotice = n[1];
			var dpState = React.useState(null);
			var detailProblem = dpState[0], setDetailProblem = dpState[1];
			var c = React.useState(false);
			var creating = c[0], setCreating = c[1];
			// KAN-107: does the open New ticket dialog hold anything the person
			// typed? CreateForm answers it into this ref on every render (it owns
			// the fields); the board reads it only when a dismissal is asked for.
			// A ref rather than state on purpose: the answer matters at one moment,
			// and re-rendering the whole board on every keystroke buys nothing.
			var createDirtyRef = React.useRef(false);
			// KAN-107: true while the "close anyway?" confirm is up over the form.
			// Unconditional state, like every other flag here — the board's hook
			// order must never depend on whether a prompt is showing.
			var dc = React.useState(false);
			var discardCreate = dc[0], setDiscardCreate = dc[1];
			var v = React.useState("board");
			var view = v[0], setView = v[1];
			var analytics = React.useState(null);
			var analyticsData = analytics[0], setAnalyticsData = analytics[1];
			var ws = React.useState([]);
			var workspaces = ws[0], setWorkspaces = ws[1];
			var cap = React.useState({ worktree: false });
			var capabilities = cap[0], setCapabilities = cap[1];
			// KAN-77: the workspace the last ticket was created in. The Host keeps it
			// for the life of the process and hands it over with `capabilities`; this
			// state only overrides that for the session at the keyboard, so the box
			// is right even before the next capabilities refetch.
			var lw = React.useState(null);
			var lastWorkspace = lw[0], setLastWorkspace = lw[1];
			var defaultWorkspace = lastWorkspace || (capabilities && capabilities.lastWorkspace) || "";
			var rc = React.useState(null);
			var routing = rc[0], setRouting = rc[1];
			var ro = React.useState(false);
			var routingOpen = ro[0], setRoutingOpen = ro[1];
			var re = React.useState(false);
			var routingEditing = re[0], setRoutingEditing = re[1];
			var rd = React.useState({});
			var routingDraft = rd[0], setRoutingDraft = rd[1];
			var rsv = React.useState(false);
			var routingSaving = rsv[0], setRoutingSaving = rsv[1];
			var rerr = React.useState(null);
			var routingError = rerr[0], setRoutingError = rerr[1];
			var dr = React.useState(null);
			var dragId = dr[0], setDragId = dr[1];
			var dp = React.useState(null);
			var dropTarget = dp[0], setDropTarget = dp[1];
			// KAN-85: the id of the open ticket a drop onto the closed column wants to
			// discard, or null when no prompt is up. Unconditional state: the board's
			// hook order must never depend on whether a prompt is showing.
			var cd = React.useState(null);
			var confirmDiscard = cd[0], setConfirmDiscard = cd[1];
			// KAN-58: on a phone the board shows Working and hides Backlog and Done
			// behind the reveal buttons above it. These flags say which of the two are
			// currently shown; the CSS only acts on them inside the mobile media query.
			var mshow = React.useState({ backlog: false, done: false });
			var mobileShow = mshow[0], setMobileShow = mshow[1];
			function toggleMobileCol(name) {
				setMobileShow(function (prev) {
					var next = { backlog: prev.backlog, done: prev.done };
					next[name] = !next[name];
					return next;
				});
			}
			// What the long-lived callbacks need to read: the current selection and
			// the detail on screen. Callbacks that outlive a render (the cards keep
			// theirs) read these instead of values captured when they were made.
			var selectedRef = React.useRef(null);
			selectedRef.current = selectedId;
			var detailRef = React.useRef(null);
			detailRef.current = detail;
			var bodyRef = React.useRef(null);

			// The Done / Discarded column is pinned at the height of the visible
			// board, so scrolling the page never moves it. The height is the body's
			// own scrollport, measured, because the board does not own the viewport.
			React.useEffect(function () {
				var el = bodyRef.current;
				if (!el) return undefined;
				function measure() { el.style.setProperty("--kb-pin-h", Math.max(240, el.clientHeight - 12) + "px"); }
				measure();
				var observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
				if (observer) observer.observe(el);
				window.addEventListener("resize", measure);
				return function () { if (observer) observer.disconnect(); window.removeEventListener("resize", measure); };
			}, []);

			// kanban-goBoardRequest: the sidebar panel row's bridge to this page's
			// state. Clicking the row while the kanban panel is already active
			// re-selects the same main key, so the store writes nothing and this
			// component stays mounted with whatever view/detail it had. The row's
			// click handler (registered in apply()) calls this to do exactly what
			// the top Board button does: show the board, close the detail.
			goBoardRequest = function () {
				setView("board");
				setSelectedId(null);
				setDetail(null);
			};

			// The board arrives by itself (see the live board store); this asks for
			// it right now, after something this page did or on request.
			// A reload the person asked for (the Refresh button) also clears whatever
			// notice is up when it works.
			function loadBoard(asked) {
				boardStore.refresh().then(function (problem) {
					if (problem) setNotice(problem);
					else if (asked === true) setNotice(null);
				});
			}
			// kanban-boardRefreshRequest: the same bridge as goBoardRequest, for the
			// orchestrator actions. They live in the tray now, but on a phone they
			// render in this header, and a pause or a restart has to re-read the board
			// through this page's own loader. When the tray is up the page is not
			// mounted, the bridge is this page's last one, and the board simply loads
			// fresh when the tray closes.
			boardRefreshRequest = loadBoard;
			// A notice that polling set is cleared by the next poll that works, and
			// by moving to another ticket or view; one a user action set stays until
			// the next action that works.
			var detailFailures = React.useRef(0);
			function detailPollOk() {
				detailFailures.current = 0;
				setDetailProblem(null);
			}
			function detailPollFailed(text) {
				detailFailures.current += 1;
				if (detailFailures.current >= POLL_FAILURES_SHOWN) setDetailProblem(text);
			}
			React.useEffect(function () {
				setNotice(null);
				detailFailures.current = 0;
				setDetailProblem(null);
			}, [selectedId, view]);
			// The ticket on screen. The Host is told which version this page holds
			// and answers "unchanged" in a line when nothing moved. The event log is
			// not part of it: its tab asks for it itself.
			function loadDetail(id) {
				var held = detailRef.current;
				var since = held && held.ticket && held.ticket.id === id ? held.token : undefined;
				rpc("ticket", { id: id, since: since, events: false }).then(function (res) {
					if (selectedRef.current !== id) return;
					if (res && res.ok) {
						detailPollOk();
						if (res.value && res.value.unchanged) return;
						if (res.value && res.value.ticket) res.value.ticket.readAt = Date.now();
						setDetail(res.value);
					} else {
						detailPollFailed(res && res.error ? res.error.message : "Could not reach the Host.");
					}
				}, function () {
					if (selectedRef.current === id) detailPollFailed("Could not reach the Host.");
				});
			}
			// The workspace and preset lists are read when the page opens and again
			// each time the new-ticket form does; they are not worth a poll.
			React.useEffect(function () {
				rpc("workspaces", {}).then(function (res) { if (res && res.ok && res.value) setWorkspaces(res.value.items || []); });
				rpc("capabilities", {}).then(function (res) { if (res && res.ok && res.value) setCapabilities(res.value); });
			}, [creating]);
			// The routing rules are read when the dialog opens.
			React.useEffect(function () {
				if (!routingOpen) return;
				rpc("config", {}).then(function (res) { if (res && res.ok && res.value) setRouting(res.value); });
			}, [routingOpen]);
			// The open ticket is fetched when it is selected, then again whenever the
			// Host says something changed (at most a few times a second). A ticket
			// whose working time is still growing is also looked at every ten seconds
			// while the tab is visible, so its live bars keep moving.
			var liveToken = live.token;
			var previousSelected = React.useRef(null);
			React.useEffect(function () {
				if (!selectedId) { previousSelected.current = null; return undefined; }
				var fresh = previousSelected.current !== selectedId;
				previousSelected.current = selectedId;
				var timer = setTimeout(function () { loadDetail(selectedId); }, fresh ? 0 : 300);
				return function () { clearTimeout(timer); };
			}, [selectedId, liveToken]);
			var detailRunning = Boolean(detail && detail.ticket && (detail.ticket.accruing || (detail.timeline || []).some(function (item) { return item.status === "running"; })));
			React.useEffect(function () {
				if (!selectedId || !detailRunning) return undefined;
				var timer = setInterval(function () { if (!document.hidden) loadDetail(selectedId); }, 10000);
				return function () { clearInterval(timer); };
			}, [selectedId, detailRunning]);
			React.useEffect(function () {
				if (view === "analytics" && analyticsData === null) {
					rpc("analytics", {}).then(function (res) { if (res && res.ok) setAnalyticsData(res.value); });
				}
			}, [view, analyticsData]);

			function act(method, payload) {
				return rpc(method, payload).then(function (res) {
					if (res && res.ok) {
						// KAN-72: a move onto a full board is not an error, so it
						// does not read as one — the notice says where the ticket
						// now stands, and the card's own park keeps saying it.
						var queued = res.value && res.value.queued;
						setNotice(queued ? queued.reason : null);
						loadBoard();
						if (selectedRef.current) loadDetail(selectedRef.current);
					} else {
						setNotice(res && res.error ? res.error.message : "That did not work.");
					}
					return res;
				}, function () { setNotice("Could not reach the Host."); });
			}

			// KAN-73 round 2: the restart and the pause used to be handlers here.
			// They are module-scope now (orchRestart / orchSetPaused) because the
			// controls moved into the tray, and the tray is mounted when this page is
			// not. The KAN-65 reasoning is unchanged: a session's tools and system
			// prompt are decorated once, when it is created, so a tool shipped by a
			// plugin release does not exist in the live orchestrator until it is
			// retired — and retiring it keeps its transcript out of the open list.

			// KAN-107: the one way out of the New ticket dialog. The × button, a
			// backdrop click and Escape all arrive through the Modal's onClose and
			// the form's Cancel button through CreateForm's, so guarding this one
			// function covers every dismissal. With text in the form it asks first
			// (the confirm below); a pristine form closes straight away.
			function closeCreating() {
				if (createDirtyRef.current) {
					setDiscardCreate(true);
					return;
				}
				setCreating(false);
			}

			var columns = board ? board.columns : { backlog: [], working: [], done: [], discarded: [] };
			var allTickets = Object.keys(columns).reduce(function (list, column) { return list.concat(columns[column] || []); }, []);
			// Done and Discarded share one column, newest closed first (the host
			// sends it ordered; the concat covers a payload without `closed`).
			var closedItems = columns.closed || (board && board.closed) || (columns.done || []).concat(columns.discarded || []);
			// KAN-72: the Working header speaks in the cap's units, so the number
			// under "Working" is the one the pill and the engine agree on.
			var wipInfo = board ? board.wip : null;
			var wipLabel = wipInfo && typeof wipInfo.occupancy === "number" ? wipInfo.occupancy + "/" + wipInfo.cap : null;
			var wipTitle = wipInfo && typeof wipInfo.occupancy === "number"
				? wipInfo.occupancy + " of the " + (columns.working || []).length + " Working cards take a slot: a parked card waits on a person, not on a worker. The cap is " + wipInfo.cap + "."
				: null;
			// KAN-85: the ticket the discard prompt names, read from the live board so
			// its key and title are current when the modal opens.
			var confirmTicket = confirmDiscard === null ? null : (allTickets.find(function (ticket) { return ticket.id === confirmDiscard; }) || null);
			return h("div", { className: "kb-root" },
				h("div", { className: "kb-pagehead" },
					h("div", { className: "kb-pagehead-main" },
						h("h1", { className: "kb-title", children: "Work" }),
					),
					h("div", { className: "kb-actions" },
						// KAN-73 round 3: Board / Analytics are a view switch, not two
						// of the same pills as everything else — as a segmented pair they
						// stop competing with the actions beside them.
						h(SegmentedControl, {
							ariaLabel: "Work view",
							value: view,
							options: [{ value: "board", label: "Board" }, { value: "analytics", label: "Analytics" }],
							onChange: function (next) { setView(next); if (next === "board") setSelectedId(null); },
							className: "kb-viewseg"
						}),
						// KAN-73 round 3: the paused chip left the header with the rest of
						// the orchestrator chrome. The button itself now carries the news —
						// a paused orchestrator is dim and colourless — and the tray pill
						// says "Paused" in words.
						h("button", {
							type: "button",
							className: "kb-btn kb-btn-orc" + orchGlowClass(orch.state, orch.paused, orch.working),
							title: orchTitle(orch.state, orch.working),
							onClick: function () { openOrchestratorTray(); },
							children: [
								h("span", { key: "glow", className: "kb-orc-glow", "aria-hidden": "true" }),
								h("span", { key: "ring", className: "kb-orc-ring", "aria-hidden": "true" }, h("span", { className: "kb-orc-disc" })),
								// Sparkles are mounted only while a turn is in flight: an
								// idle ring is a still, glowing ring, not a paused show.
								orch.working ? sparklePositions(ORC_SPARKLES).map(function (sp, i) {
									return h("span", {
										key: "sp" + i,
										className: "kb-orc-spark",
										style: { left: sp.x + "%", top: sp.y + "%", "--kb-spark-dx": sp.dx + "px", "--kb-spark-dy": sp.dy + "px", animationDelay: "-" + sp.delay + "s" }
									});
								}) : null,
								h("span", { key: "label", className: "kb-orc-label", children: "Open orchestrator" })
							]
						}),
						// KAN-73 round 2: the switch arrow and the two orchestrator
						// actions left the desktop header for the tray pill. They stay
						// in the markup behind a phone-only class, because at ≤768px the
						// tray never opens and moving them out of reach would take a
						// control away rather than tidy the header.
						h("span", { className: "kb-orc-mobileonly" }, h(OrchestratorActions)),
						h(WipControl, { wip: board ? board.wip : null, onSave: function (cap) { return act("setWipCap", { cap: cap }); } }),
						h("span", { className: "kb-actions-tail" },
							h("button", { className: "kb-btn ghost", onClick: function () { setRoutingOpen(true); }, children: "Model routing" }),
							h("button", { className: "kb-btn ghost", title: "Re-read the board now", onClick: function () { loadBoard(true); }, children: "Refresh" }),
							h("button", { className: "kb-btn primary", onClick: function () { setCreating(true); setSelectedId(null); setView("board"); }, children: "+ New ticket" })
						)
					),
					// KAN-68: the lifecycle every ticket walks, drawn as a ribbon the
					// full width of the columns. Static on purpose — the five stages
					// do not depend on the board payload, so they render before it
					// arrives. Labels float under each stage on a wide screen and drop
					// out on a phone, where the bar is only a colour cue.
					h("div", { className: "kb-flow", title: "Every ticket runs these five stages, one sequential workflow session each" },
						PHASES.map(function (phase) {
							return h("div", { key: phase, className: "kb-flow-seg kb-flow-seg-" + phase },
								h("span", { className: "kb-flow-bar" }),
								h("span", { className: "kb-flow-label", children: phaseLabel(phase) })
							);
						})
					)
				),
				h("div", { className: "kb-body", ref: bodyRef },
					notice || live.error || detailProblem || orchNews.text ? h("div", { className: "kb-notice" }, notice || live.error || detailProblem || orchNews.text) : null,
					h(Modal, {
						open: creating,
						title: "New ticket",
						onClose: closeCreating
					}, h(CreateForm, {
						workspaces: workspaces,
						worktreeAvailable: Boolean(capabilities.worktree),
						presets: capabilities.presets || null,
						defaultWorkspace: defaultWorkspace,
						dirtyRef: createDirtyRef,
						onClose: closeCreating,
						onCreated: function (ticket, workspace) {
							if (workspace) setLastWorkspace(workspace);
							createDirtyRef.current = false;
							setCreating(false);
							setSelectedId(ticket.id);
							loadBoard();
						}
					})),
					// KAN-107: the guard on a dirty dismissal, same shape as the
					// discard-ticket confirm under it. Only the topmost dialog
					// answers Escape, so ×, the backdrop and Escape here close the
					// prompt alone and leave the half-written ticket on screen.
					h(Modal, { open: discardCreate, title: "Discard ticket", onClose: function () { setDiscardCreate(false); } },
						h("div", { className: "kb-form" },
							h("div", { className: "kb-hint", children: "Close the new ticket dialog? The text you typed will be lost." }),
							h("div", { className: "kb-row" },
								h("button", { className: "kb-btn", onClick: function () { setDiscardCreate(false); }, children: "Keep editing" }),
								h("button", { className: "kb-btn danger", onClick: function () { createDirtyRef.current = false; setCreating(false); setDiscardCreate(false); }, children: "Discard" })))),
					h(Modal, { open: confirmDiscard !== null, title: "Discard ticket", onClose: function () { setConfirmDiscard(null); } },
						h("div", { className: "kb-form" },
							h("div", { className: "kb-hint", children: confirmTicket ? "Discard " + confirmTicket.key + " - " + confirmTicket.title + "? It moves to the Done / Discarded column as Discarded and stops any sessions working on it." : "Discard this ticket? It moves to the Done / Discarded column as Discarded." }),
							h("div", { className: "kb-row" },
								h("button", { className: "kb-btn", onClick: function () { setConfirmDiscard(null); }, children: "Cancel" }),
								h("button", { className: "kb-btn danger", onClick: function () { discardTicket(confirmDiscard); }, children: "Discard" })))),
					selectedId ? h(TicketDetail, {
						detail: detail,
						liveToken: liveToken,
						presets: capabilities.presets || null,
						onBack: function () { setSelectedId(null); setDetail(null); },
						onSave: function (id, patch, images) { return act("update", { id: id, patch: patch, images: images || [] }); },
						onResolve: function (id, action, instruction) { return act("resolve", { id: id, action: action, instruction: instruction }); },
						onAction: function (id, action, extra) { return act("action", Object.assign({ id: id, action: action }, extra || {})); },
						onApprove: function (id) { return act("action", { id: id, action: "approve" }); },
						onRecover: function (sessionId) { return act("action", { id: selectedId, action: "recoverSession", sessionId: sessionId }); }
					}) : view === "analytics" ? h("div", { style: { maxWidth: 900 } }, h(AnalyticsPanel, { data: analyticsData })) : h("div", null,
						h("div", { className: "kb-mobcolbar" },
							h("button", { className: "kb-btn kb-col-toggle" + (mobileShow.backlog ? " on" : ""), "aria-pressed": mobileShow.backlog, onClick: function () { toggleMobileCol("backlog"); }, children: "Backlog" + (columns.backlog.length ? " · " + columns.backlog.length : "") }),
							h("button", { className: "kb-btn kb-col-toggle" + (mobileShow.done ? " on" : ""), "aria-pressed": mobileShow.done, onClick: function () { toggleMobileCol("done"); }, children: "Done" + (closedItems.length ? " · " + closedItems.length : "") })
						),
						h("div", { className: "kb-cols" + (mobileShow.backlog ? " show-backlog" : "") + (mobileShow.done ? " show-done" : "") },
							h(Column, { column: "backlog", label: "Backlog", items: columns.backlog, onOpen: open, dragId: dragId, dropTarget: dropTarget, onDragStart: startDrag, onDragEnd: finishDrag, onDragOverColumn: dragOverColumn, onDropAt: dropAt, onStartPlanning: startPlanningNow, onStartBuild: startBuildNow }),
							h(Column, { column: "working", label: "Working", items: columns.working, countLabel: wipLabel, countTitle: wipTitle, onOpen: open, dragId: dragId, dropTarget: dropTarget, onDragStart: startDrag, onDragEnd: finishDrag, onDragOverColumn: dragOverColumn, onDropAt: dropAt, onStartPlanning: startPlanningNow, onStartBuild: startBuildNow }),
							h(Column, { column: "done", label: "Done / Discarded", items: closedItems, onOpen: open, dragId: dragId, dropTarget: dropTarget, onDragStart: startDrag, onDragEnd: finishDrag, onDragOverColumn: dragOverColumn, onDropAt: dropAt })
						)
					)
				),
				h(Modal, { open: routingOpen, title: "Model routing", onClose: function () { setRoutingOpen(false); setRoutingEditing(false); setRoutingError(null); },
					actions: routing && routing.writable !== false && !routingEditing ? h("button", { className: "kb-iconbtn", title: "Edit routing", "aria-label": "Edit routing", onClick: startRoutingEdit }, h(PencilIcon)) : null },
					routing ? h(RoleRouting, {
						routes: routing.routes,
						roles: routing.roles,
						groups: routing.groups,
						editing: routingEditing,
						draft: routingDraft,
						saving: routingSaving,
						error: routingError,
						onDraft: updateRoutingDraft,
						onSave: saveRouting,
						onCancel: cancelRoutingEdit
					}) : h("div", { className: "kb-hint", children: "Loading routing…" }))
			);

			function startRoutingEdit() {
				if (!routing || routing.writable === false) return;
				var draft = {};
				ROUTING_ROLES.forEach(function (role) {
					var route = (routing.routes || {})[role] || {};
					// A level the row's model does not offer is dropped here, not
					// just hidden, so the draft can never carry an unsendable value.
					draft[role] = { provider: route.provider || "", model: route.model || "", reasoningEffort: sendableEffort(routing.groups, route.provider, route.model, route.reasoningEffort) || "" };
				});
				setRoutingDraft(draft);
				setRoutingError(null);
				setRoutingEditing(true);
			}
			function updateRoutingDraft(role, patch) {
				var next = Object.assign({}, routingDraft);
				next[role] = Object.assign({}, next[role], patch);
				setRoutingDraft(next);
			}
			function cancelRoutingEdit() {
				setRoutingEditing(false);
				setRoutingError(null);
			}
			function saveRouting() {
				if (!routing) return;
				var roles = ROUTING_ROLES;
				var routes = roles.map(function (role) {
					var entry = routingDraft[role] || {};
					// Same rule as the seed, applied at the boundary: "" is the
					// dialog's Default, and a level the row's model does not offer
					// goes out as null so the host clears it instead of rejecting
					// the whole save.
					return {
						role: role,
						provider: entry.provider,
						model: entry.model,
						reasoningEffort: sendableEffort(routing.groups, entry.provider, entry.model, entry.reasoningEffort),
					};
				});
				setRoutingSaving(true);
				setRoutingError(null);
				rpc("setRoutes", { routes: routes, revision: routing.revision }).then(function (res) {
					if (res && res.ok) {
						var nextRoutes = Object.assign({}, routing.routes);
						routes.forEach(function (route) { nextRoutes[route.role] = Object.assign({}, nextRoutes[route.role] || {}, { provider: route.provider, model: route.model, reasoningEffort: route.reasoningEffort }); });
						setRouting(Object.assign({}, routing, { routes: nextRoutes }));
						setRoutingEditing(false);
						setTimeout(function () { rpc("config", {}).then(function (next) { if (next && next.ok) setRouting(next.value); }); }, 6000);
					} else {
						setRoutingError(res && res.error ? res.error.message : "Could not save routing.");
					}
				}, function () { setRoutingError("Could not reach the Host."); }).finally(function () { setRoutingSaving(false); });
			}
			function open(id) { setSelectedId(id); }
			function reorder(id, beforeId) {
				if (id === beforeId) return Promise.resolve(null);
				var payload = { id: id };
				if (beforeId) payload.beforeId = beforeId;
				return rpc("reorder", payload);
			}
			// Through `act` so a failure lands in the page notice and a success
			// refreshes the board (and the detail, if one is open).
			function startPlanningNow(id) {
				return act("action", { id: id, action: "startPlanning" });
			}
			function startBuildNow(id) {
				return act("action", { id: id, action: "startBuild" });
			}
			function startDrag(id) {
				setDragId(id);
				setDropTarget(null);
			}
			function finishDrag() {
				setDragId(null);
				setDropTarget(null);
			}
			// Called continuously while the pointer moves: only a changed target
			// is state, so a still pointer re-renders nothing.
			function dragOverColumn(column, beforeId) {
				if (dragId === null) return;
				setDropTarget(function (prev) {
					return prev && prev.column === column && prev.beforeId === beforeId ? prev : { column: column, beforeId: beforeId };
				});
			}
			function dropAt(id, column, beforeId) {
				finishDrag();
				// KAN-85: a drop onto the closed column is a request to discard, not a move
				// and not a reorder. It asks first - the confirm modal names the ticket - and
				// only the confirm sends anything (to discarded; done stays approval-only). A
				// card already closed has nothing to discard, so dropping it back there is a
				// no-op: no state change, no optimistic update, no RPC.
				if (column === "done") {
					var dropped = allTickets.find(function (ticket) { return ticket.id === id; });
					if (dropped && (dropped.column === "backlog" || dropped.column === "working")) setConfirmDiscard(id);
					return;
				}
				var source = allTickets.find(function (ticket) { return ticket.id === id; });
				if (source === undefined) return;
				var ids = (columns[column] || []).map(function (ticket) { return ticket.id; });
				var sameColumn = source.column === column;
				if (sameColumn && dropIsNoop(ids, id, beforeId)) return;
				// Show the card where it was dropped before the requests return,
				// and hold back boards from the Host until they have: an older one
				// would put the card back where it was for a moment.
				boardStore.hold();
				boardStore.update(function (prev) { return Object.assign({}, prev, { columns: moveInColumns(prev.columns, id, column, beforeId) }); });
				var work = sameColumn ? reorder(id, beforeId) : rpc("move", { id: id, column: column }).then(function (res) {
					if (res && res.ok && ids.length > 0) return reorder(id, beforeId);
					return res;
				});
				work.then(function (res) {
					if (res && res.ok === false) setNotice(res.error ? res.error.message : "That did not work.");
					// KAN-72: the drag onto a full board queued the card instead
					// of moving it. Say so — the card snapped back to where it
					// was, and without this line it looks like the drop failed.
					else if (res && res.value && res.value.queued) setNotice(res.value.queued.reason);
					else setNotice(null);
				}, function () { setNotice("Could not reach the Host."); }).then(function () {
					boardStore.release();
					loadBoard();
					if (selectedRef.current) loadDetail(selectedRef.current);
				});
			}

			// KAN-85: the confirm side of a drag onto the closed column. Same hold /
			// optimistic-update / notice / release / reload shape as a normal drop, but
			// the move always goes to `discarded` (never `done`), and there is no trailing
			// reorder: the closed column is ordered by close time, so a position anchored
			// on a done card is not honoured (the reorder endpoint answers not_found).
			function discardTicket(id) {
				setConfirmDiscard(null);
				var source = allTickets.find(function (ticket) { return ticket.id === id; });
				if (source === undefined) return;
				boardStore.hold();
				boardStore.update(function (prev) {
					var moved = Object.assign({}, source, { column: "discarded" });
					return Object.assign({}, prev, {
						columns: moveInColumns(prev.columns, id, "discarded", null),
						closed: [moved].concat((prev.closed || []).filter(function (ticket) { return ticket.id !== id; }))
					});
				});
				rpc("move", { id: id, column: "discarded" }).then(function (res) {
					if (res && res.ok === false) setNotice(res.error ? res.error.message : "That did not work.");
					else if (res && res.value && res.value.queued) setNotice(res.value.queued.reason);
					else setNotice(null);
				}, function () { setNotice("Could not reach the Host."); }).then(function () {
					boardStore.release();
					loadBoard();
					if (selectedRef.current) loadDetail(selectedRef.current);
				});
			}
		}

		// ------------------------------------------------- phase-change banner
		//
		// A turn that ends on a kanban_* tool call moved the ticket, but the
		// chat view only showed the call. This entry renders one line at the
		// turn tail — below the "Completed in …" disclosure, never folded into
		// it — naming the transition the turn caused.
		//
		// The call itself is not proof: a phase-gated call can be refused and a
		// submission can be rejected by validation, and both look identical in
		// the transcript. So the banner is validated against the ticket's real
		// phase through the host's sessionInfo endpoint, and renders nothing
		// until that phase confirms the transition. The engine settles the
		// phase a beat after the turn concludes, so an unconfirmed banner
		// retries on a short backoff and then gives up quietly.

		var PHASE_ORDER = { plan: 0, implement: 1, review: 2, verify: 3, closed: 4 };
		var BANNER_RETRIES = 5;
		// Confirmed banners only: a turn that has not been validated yet must
		// refetch, so failures are deliberately never cached.
		var bannerCache = new Map();
		// One entry per kanban turn ever rendered, in one browser tab that may stay
		// open for weeks, so the cache needs a ceiling. A Map keeps insertion order,
		// so the first key is the oldest entry and eviction is one delete.
		var BANNER_CACHE_MAX = 200;

		function rememberBanner(key, value) {
			if (bannerCache.has(key)) bannerCache.delete(key);
			bannerCache.set(key, value);
			while (bannerCache.size > BANNER_CACHE_MAX) {
				var oldest = bannerCache.keys().next();
				if (oldest.done) break;
				bannerCache.delete(oldest.value);
			}
		}

		function parseToolArgs(raw) {
			if (typeof raw !== "string" || raw === "") return {};
			try {
				var value = JSON.parse(raw);
				return value !== null && typeof value === "object" ? value : {};
			} catch (error) {
				return {};
			}
		}

		function kanbanCallsInTurn(turn) {
			var out = [];
			var steps = turn && Array.isArray(turn.steps) ? turn.steps : [];
			for (var i = 0; i < steps.length; i += 1) {
				var reader = steps[i] ? steps[i].data : null;
				if (!reader || typeof reader.get !== "function") continue;
				var assistant = null;
				try {
					assistant = reader.get("assistant-step");
				} catch (error) {
					assistant = null;
				}
				var blocks = assistant && Array.isArray(assistant.blocks) ? assistant.blocks : [];
				for (var j = 0; j < blocks.length; j += 1) {
					var block = blocks[j];
					if (!block || block.kind !== "tool-call") continue;
					if (typeof block.name !== "string" || block.name.indexOf("kanban_") !== 0) continue;
					out.push({ name: block.name, args: parseToolArgs(block.argsRaw) });
				}
			}
			return out;
		}

		// One line, always: the CSS ellipsis does the truncating and the element's
		// title carries the whole thing, so a long plan summary or review
		// instruction is shortened for the eye and never for the reader who wants
		// the rest.
		function oneLine(value) {
			return String(value === null || value === undefined ? "" : value).replace(/\s+/g, " ").trim();
		}

		/** What a review call said for itself: its instruction, else its reasons. */
		function callFeedback(args) {
			if (!args || typeof args !== "object") return "";
			var instruction = typeof args.instruction === "string" ? args.instruction : "";
			var reasons = Array.isArray(args.reasons)
				? args.reasons.filter(function (r) { return typeof r === "string"; }).join("; ")
				: "";
			return oneLine(instruction !== "" ? instruction : reasons);
		}

		/**
		 * Is the ticket's latest review artifact the one this call submitted? The
		 * engine stores the submitted object verbatim, so verdict, reasons and
		 * condition ids together identify it. Absent or unreadable args cannot be
		 * matched, and are treated as latest so an old transcript still renders.
		 */
		function sameReview(args, review) {
			if (!review || typeof review !== "object") return false;
			if (!args || typeof args !== "object" || Object.keys(args).length === 0) return true;
			var parts = (value) => [
				String(value.verdict || "").toLowerCase(),
				Array.isArray(value.reasons) ? value.reasons.join("|") : "",
				Array.isArray(value.done_when) ? value.done_when.map((row) => String(row && row.id)).join("|") : "",
				String(value.instruction || ""),
			];
			var mine = parts(args);
			var theirs = parts(review);
			// Nothing to identify by — a truncated argsRaw. The verdict alone is all
			// there is, so compare that rather than silence a real transition.
			if (mine.slice(1).every((part) => part === "")) return mine[0] === theirs[0];
			return mine.join("::") === theirs.join("::");
		}

		function conditionIds(info) {
			var plan = info && info.plan;
			var list = plan && Array.isArray(plan.conditions) ? plan.conditions : (plan && Array.isArray(plan.done_when) ? plan.done_when : []);
			var ids = list.map(function (item) { return item && item.id ? String(item.id) : ""; }).filter(Boolean);
			return ids.join(", ");
		}

		/**
		 * Decide the one banner line for a turn, or null when nothing about this
		 * turn is confirmed yet. Two sources, and each answers a different question:
		 * the call's own arguments say what this turn tried to do, and the ticket's
		 * real phase says whether it actually happened. A banner needs both — the
		 * phase alone cannot tell a failed review from a later passed one in the
		 * same session, and the call alone cannot tell an accepted submission from
		 * one a phase gate refused.
		 */
		function bannerFor(calls, info) {
			if (!info || !info.ticket) return null;
			var ticket = info.ticket;
			var phase = String(ticket.phase || "");
			var order = Object.prototype.hasOwnProperty.call(PHASE_ORDER, phase) ? PHASE_ORDER[phase] : -1;
			var summary = info.plan && typeof info.plan.summary === "string" ? oneLine(info.plan.summary) : "";
			var ids = conditionIds(info);
			for (var i = calls.length - 1; i >= 0; i -= 1) {
				var name = calls[i].name;
				if (name === "kanban_submit_plan" && info.plan && order >= PHASE_ORDER.implement) {
					return {
						tone: "plan",
						text: "Plan submitted" + (summary ? " — " + summary : "") + (ids ? " · Done when: " + ids : "") + ". Now proceeding to build.",
					};
				}
				if (name === "kanban_submit_implementation" && order >= PHASE_ORDER.review) {
					return {
						tone: "build",
						text: "Implementation submitted — here's the plan: " + (summary || "see the plan") + (ids ? " · done when: " + ids : "") + ". Now proceeding to self-review.",
					};
				}
				if (name === "kanban_submit_review") {
					// Which transition to look for is decided by the verdict THIS call
					// carried, not by where the ticket happens to sit now. A session
					// with one rework round holds a failed review and a later passed
					// one, and reading only the current phase would label both of
					// them "Review passed" — the opposite of what the first turn did.
					var verdict = typeof calls[i].args.verdict === "string" ? calls[i].args.verdict.toLowerCase() : "";
					// And an outcome belongs to this turn only if the ticket's latest
					// review is the one this call submitted. The engine stores the
					// submitted object verbatim, so a mismatch means a later round has
					// already replaced it and nothing can be claimed here.
					var isLatest = sameReview(calls[i].args, info.review);
					// The text is the call's own too: info.reviewFeedback is the
					// ticket's latest artifact, so every earlier round would else
					// display the newest round's feedback.
					var own = callFeedback(calls[i].args);
					if (verdict === "fail" && phase === "implement") {
						// The call's own instruction is truthful about this turn
						// whatever round the ticket is in now, so no identity check is
						// needed here — only the phase, which confirms a fail actually
						// sent the work back.
						var failText = own !== "" ? own : oneLine(info.reviewFeedback || "");
						return { tone: "warn", text: "Review status: not finished" + (failText ? " — " + failText : "") + ". Back to implementation." };
					}
					if (verdict === "pass" && order >= PHASE_ORDER.verify && isLatest) {
						return { tone: "ok", text: "Review passed — all conditions met. Now proceeding to approval." };
					}
					if (verdict === "pass" && phase === "implement" && isLatest && info.reviewRejected === true) {
						// The reviewer claimed a complete pass and the code check sent
						// it back: the gaps are the engine's, so the ticket's feedback
						// is the honest text here and the call's own is the fallback.
						// `reviewRejected` is what proves that reading. Without it a
						// pass that landed and was later returned to implement by an
						// approval follow-up plan would be called "not finished" — the
						// opposite of its own turn, which is the whole bug this banner
						// exists to avoid.
						var gaps = oneLine(info.reviewFeedback || "");
						if (gaps === "") gaps = own;
						return { tone: "warn", text: "Review status: not finished" + (gaps ? " — " + gaps : "") + ". Back to implementation." };
					}
					// No verdict to read means the call's args never parsed — a turn
					// interrupted mid-call, or a tool-call block still streaming
					// (argsRaw is documented as "original argument JSON or incomplete
					// raw text"). A schema-valid review always carries a verdict, so
					// there is nothing to infer here: rendering a phase-only reading
					// would claim an outcome for a call that may never have run, which
					// is the exact mistake the last two releases removed. Silence.
				}
				if (name === "kanban_approve" && ticket.column === "done") {
					return { tone: "ok", text: "Ticket approved and closed." };
				}
				if (name === "kanban_discard" && ticket.column === "discarded") {
					return { tone: "warn", text: "Ticket discarded." };
				}
			}
			return null;
		}

		function fetchSessionInfo(sessionId) {
			return rpc("sessionInfo", { sessionId: sessionId }).then(function (res) {
				return res && res.ok && res.value ? res.value : null;
			}, function () {
				return null;
			});
		}

		function PhaseBanner(props) {
			var turn = props.turn;
			var sessionId = props.kanbanSessionId;
			var calls = React.useMemo(function () { return turn ? kanbanCallsInTurn(turn) : []; }, [turn]);
			var state = React.useState(null);
			var banner = state[0], setBanner = state[1];
			var turnKey = turn && typeof turn.turn === "number" ? turn.turn : -1;
			React.useEffect(function () {
				if (!sessionId || calls.length === 0) return undefined;
				var cacheKey = sessionId + ":" + turnKey;
				if (bannerCache.has(cacheKey)) {
					setBanner(bannerCache.get(cacheKey));
					return undefined;
				}
				var alive = true;
				var timer = 0;
				var tries = 0;
				function attempt() {
					tries += 1;
					fetchSessionInfo(sessionId).then(function (info) {
						if (!alive) return;
						var next = bannerFor(calls, info);
						if (next) {
							rememberBanner(cacheKey, next);
							setBanner(next);
							return;
						}
						if (tries < BANNER_RETRIES) timer = setTimeout(attempt, tries * 1500);
					});
				}
				attempt();
				return function () {
					alive = false;
					if (timer) clearTimeout(timer);
				};
			}, [sessionId, turnKey, calls]);
			if (!banner) return null;
			return h("div", { className: "kb-banner " + banner.tone, title: banner.text, children: h("span", { className: "kb-banner-text", children: banner.text }) });
		}

		// ------------------------------------------------------------------ apply

		function apply(ctx) {
			connection = ctx.connection !== undefined ? ctx.connection : ctx.get ? ctx.get("connection") : null;
			// KAN-73: the working indicator reads the shell's own session list, so
			// grab the service here rather than waiting for the first session open
			// to do it. Optional: without it the ring simply never lights up.
			try { uiWorkspaceRef = ctx.get ? ctx.get("uiWorkspace") : null; } catch (error) { uiWorkspaceRef = null; }
			openSessionById = function (sessionId) {
				return new Promise(function (resolveOpen) {
					function failed(text) { resolveOpen({ ok: false, error: text }); }
					try {
						var uiWorkspace = ctx.get("uiWorkspace");
						uiWorkspaceRef = uiWorkspace;
						if (!uiWorkspace || typeof uiWorkspace.openSession !== "function") { failed("The session view is not available in this window."); return; }
						// A session the list has finished loading and does not
						// contain is gone (deleted, or never reached the list):
						// say so instead of navigating to nothing.
						var snapshot = uiWorkspace.sessions && uiWorkspace.sessions.list && typeof uiWorkspace.sessions.list.getSnapshot === "function" ? uiWorkspace.sessions.list.getSnapshot() : null;
						if (snapshot && snapshot.phase === "ready" && snapshot.byId && !snapshot.byId[sessionId]) { failed("Session " + sessionId + " is not in the session list; it may have been deleted."); return; }
						var opened = uiWorkspace.openSession(sessionId);
						Promise.resolve(opened).then(function () {
							// Hold the loading state until the session is the current one
							// (bounded), so the click visibly does something. The shell
							// says which session that is by its retention source — the
							// list snapshot has no `current` field to read.
							var waited = 0;
							(function settle() {
								var now = uiWorkspace.sessions && uiWorkspace.sessions.list && typeof uiWorkspace.sessions.list.getSnapshot === "function" ? uiWorkspace.sessions.list.getSnapshot() : null;
								var row = now && now.byId ? now.byId[sessionId] : null;
								var isMain = Boolean(row && row.retainedBy && Number(row.retainedBy.mainView || 0) > 0);
								if (!now || isMain || waited >= 1500) { resolveOpen({ ok: true }); return; }
								waited += 100;
								setTimeout(settle, 100);
							})();
						}, function (error) { failed("Could not open the session: " + (error && error.message ? error.message : String(error))); });
					} catch (error) {
						failed("Could not open the session: " + (error && error.message ? error.message : String(error)));
					}
				});
			};
			var slots = ctx.slots !== undefined ? ctx.slots : ctx.get ? ctx.get("slots") : undefined;
			if (!slots) {
				console.error("dsh-kanban: slots service missing - the board stays off");
				return;
			}
			ensureStyles();
			// Clicking this plugin's own sidebar row while the kanban panel is
			// already active would otherwise do nothing: the row's selectPanel
			// writes the same store value, no subscriber notification fires, and
			// KanbanPage stays mounted on whatever view or ticket detail it had.
			// Capture the click before React's own handler and reset the page to
			// the Board, exactly what the top Board button does. The row is
			// identified by the plugin-unique icon wrapper it renders — present in
			// both the wide sidebar and the collapsed rail — and the layout guard
			// means the reset only happens when kanban is already the active
			// panel; a click that first opens the panel needs no reset, the page
			// mounts on the board. If the layout service is unavailable the guard
			// degrades to always resetting: harmless, since goBoardRequest only
			// exists while KanbanPage is mounted.
			var layout = null;
			try {
				layout = ctx.layout !== undefined ? ctx.layout : ctx.get ? ctx.get("layout") : null;
			} catch (error) { layout = null; }
			// KAN-73: the tray dismisses itself by returning the centre column to the
			// board, and watches the panel selection for the moment the person goes
			// somewhere else on their own. Both need the layout service; without it
			// the tray still opens, it just stays until it is closed.
			layoutRef = layout;
			ctx.effect(function () {
				function onDocumentClick(event) {
					if (event.button) return;
					var target = event.target;
					if (!target || typeof target.closest !== "function") return;
					var row = target.closest("button");
					if (!row || !row.querySelector(".kb-nav-icon-wrap")) return;
					if (layout && layout.panelInfo && typeof layout.panelInfo.getSnapshot === "function") {
						var info = layout.panelInfo.getSnapshot();
						if (!info || info.activePanelId !== "kanban") return;
					}
					if (goBoardRequest) goBoardRequest();
				}
				document.addEventListener("click", onDocumentClick, true);
				return function () { document.removeEventListener("click", onDocumentClick, true); };
			}, "dsh-kanban: sidebar row click resets to board");
			ctx.effect(function () {
				return slots.inject("sidebar.panellist", function () {
					return slots.register(
						{ name: "sidebar.panellist", id: "kanban", order: 20, label: function () { return "Kanban"; } },
						KanbanIcon
					);
				});
			}, "dsh-kanban: sidebar panel");
			ctx.effect(function () {
				return slots.inject("main", function () {
					return slots.register({ name: "main", key: "kanban" }, KanbanPage);
				});
			}, "dsh-kanban: board page");
			ctx.effect(function () {
				return slots.inject("conversation.chat.turnTail", function () {
					return slots.register(
						{
							name: "conversation.chat.turnTail",
							id: "kanban-phase-banner",
							order: 30,
							inject: function (sessionId) { return { kanbanSessionId: sessionId }; },
						},
						PhaseBanner
					);
				});
			}, "dsh-kanban: turn phase banner");
			// KAN-73: the orchestrator tray lives in the frame-wide overlay layer,
			// above every column and outside their scroll containers, because the
			// thing it frames is the session in the centre column and the thing it
			// covers is the rest of the shell.
			ctx.effect(function () {
				return slots.inject("shell.overlay", function () {
					return slots.register(
						{
							name: "shell.overlay",
							id: "kanban-orchestrator-tray",
							order: 40,
							label: function () { return "Orchestrator tray"; },
						},
						OrchestratorTray
					);
				});
			}, "dsh-kanban: orchestrator tray");
		}

		exports.apply = apply;
		exports.inject = ["connection", "slots", "layout"];
		return module.exports;
	}
});
