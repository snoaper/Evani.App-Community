// What the recovery screen says and offers, from the shell's facts
// (state.json, rust-shell/shell/src/recovery.rs). Plain logic, no page: the
// page (recovery.js) draws it, and scripts/recovery-screen-check.mjs checks
// every case in Node.
//
//   state.why            start-failed | engine-ended | no-window | page-not-loaded | asked
//   state.engineRunning  the engine (the app's main code) is still running
//   state.hasWindow      the app's own window exists
//   state.errors         errors the engine reported while starting
//   state.waitedSeconds  how long since Evani.App started
//
// No action deletes, resets or rewrites anything you made (the owner's rule):
// there is no such action to offer, and the shell has none to run.
;(function (root) {
  'use strict'

  var ACTIONS = ['try-again', 'safe-start', 'reset-window', 'open-logs', 'copy-report', 'close-screen', 'quit']

  function secondsText(n) {
    var s = Math.max(0, Math.round(Number(n) || 0))
    if (s < 90) return s + ' seconds'
    return Math.round(s / 60) + ' minutes'
  }

  function words(state) {
    var running = !!(state.engineRunning || state.hasWindow)
    var waited = secondsText(state.waitedSeconds)
    var errors = Number(state.errors) || 0
    switch (state.why) {
      case 'start-failed':
        return {
          title: 'Evani.App couldn’t start',
          text: 'Part of Evani.App stopped with an error while it was starting, so its window couldn’t open. Your projects, chats and settings are safe. Try again first. If this screen comes back, copy a bug report and email it to us.'
        }
      case 'engine-ended':
        return {
          title: 'Evani.App stopped while starting',
          text: 'Evani.App’s engine closed before its window could open. Your projects, chats and settings are safe. Try again first. If this screen comes back, copy a bug report and email it to us.'
        }
      case 'no-window':
        return {
          title: 'Evani.App is taking a long time to start',
          text: errors
            ? 'It started ' + waited + ' ago and hit an error on the way, so its window hasn’t opened. You can keep waiting, but trying again usually helps. If this screen comes back, copy a bug report and email it to us.'
            : 'It started ' + waited + ' ago, but its window still hasn’t opened. You can keep waiting or try again. If this screen comes back, copy a bug report and email it to us.'
        }
      case 'page-not-loaded':
        return {
          title: 'Evani.App’s window didn’t finish loading',
          text: 'Its window opened ' + waited + ' ago, but its screens still haven’t loaded. You can keep waiting or try again. If this screen comes back, copy a bug report and email it to us.'
        }
      default:
        return {
          title: 'Evani.App recovery',
          text: running
            ? 'You held Shift while opening Evani.App, so here are its recovery options. Evani.App is still running as it was.'
            : 'You held Shift while opening Evani.App, so it hasn’t started yet. Choose how to start it.'
        }
    }
  }

  function view(state) {
    state = state || {}
    var why = state.why || 'asked'
    var asked = why === 'asked'
    var running = !!(state.engineRunning || state.hasWindow)
    var w = words(state)
    var canClose = asked ? running : !!state.engineRunning && (why === 'no-window' || why === 'page-not-loaded')
    var list = []
    list.push({
      id: 'try-again',
      label: asked && !running ? 'Start normally' : 'Try again',
      desc: running ? 'Closes Evani.App and opens it again, the normal way.' : 'Opens Evani.App again, the normal way.',
      primary: true
    })
    list.push({
      id: 'safe-start',
      label: 'Start without your last session',
      desc: 'Opens Evani.App without restarting the last project’s work, the web chats or paused work. Nothing is deleted: the next normal start picks it all up again.'
    })
    list.push({
      id: 'reset-window',
      label: 'Reset window position',
      desc: state.hasWindow ? 'Moves the window to the middle of your main screen, at its normal size.' : 'Opens Evani.App with its window in the middle of your main screen, at its normal size.'
    })
    list.push({ id: 'open-logs', label: 'Open the log folder', desc: 'Shows the folder with Evani.App’s log files, so you can attach them to an email to us.' })
    list.push({ id: 'copy-report', label: 'Copy a bug report', desc: 'Copies a short report of what went wrong, ready to paste into an email to us. No passwords or keys.' })
    if (canClose) {
      list.push({
        id: 'close-screen',
        label: asked ? 'Back to Evani.App' : 'Keep waiting',
        desc: asked ? 'Closes this screen. Evani.App carries on as it was.' : 'Closes this screen. Evani.App keeps starting and opens its window when it’s ready.'
      })
    }
    list.push({ id: 'quit', label: 'Close Evani.App', desc: 'Closes Evani.App completely. Open it again from the Start menu whenever you like.', quiet: true })
    return { why: why, title: w.title, text: w.text, actions: list }
  }

  // What the page says after an action (the shell's answer, or the page's own when it can't reach it).
  function after(id, answer) {
    if (answer && answer.message) return answer.message
    if (answer && answer.ok === false) return 'That didn’t work. Please close this window and open Evani.App again.'
    switch (id) {
      case 'copy-report':
        return 'Copied. Paste it into an email to us.'
      case 'open-logs':
        return 'The log folder is open in File Explorer.'
      case 'try-again':
      case 'safe-start':
        return 'Starting Evani.App again…'
      default:
        return ''
    }
  }

  var api = { ACTIONS: ACTIONS, view: view, after: after, secondsText: secondsText }
  root.EvaniRecoveryView = api
  if (typeof module === 'object' && module && module.exports) module.exports = api
})(typeof window !== 'undefined' ? window : globalThis)
