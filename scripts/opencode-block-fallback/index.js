// opencode plugin: a step that Gemini Enterprise blocks goes on with another model.
//
// opencode 2.4 ends the turn on finish_reason "content_filter", so the notice
// the bridge sends reaches no model and the session just stops. This switches
// the session to a model outside Gemini Enterprise and runs the step again,
// with the whole conversation. The next message goes to the first model again.
//
// Install: add the absolute path of this folder to "plugins" in
// ~/.config/opencode/opencode.json.

const FALLBACKS = [
  { providerID: 'opencode-go', id: 'muse-ember-1.1' },
  { providerID: 'opencode', id: 'deepseek-v4.1-flash-free' }
];

const same = (a, b) => Boolean(a && b) && a.providerID === b.providerID && a.id === b.id;

export default {
  id: 'gemini-block-fallback',
  async setup(ctx) {
    // sessionID -> { from: the blocked model, index: the fallback in use }
    // shortcut: in memory only, so after an opencode restart a switched session
    // keeps its fallback; store it in the session metadata if that matters.
    const switched = new Map();

    await ctx.session.hook('retry', async (event) => {
      const { sessionID, model, error } = event;
      const state = switched.get(sessionID);
      let next;
      if (model.providerID === 'gemini-bridge') {
        if (error.type !== 'provider.content-filter') return;
        next = { from: model, index: 0 };
      } else {
        // The fallback failed for good too, for example out of quota.
        if (event.decision.retry || !state || !same(model, FALLBACKS[state.index])) return;
        next = { from: state.from, index: state.index + 1 };
      }
      if (next.index >= FALLBACKS.length) return;
      await ctx.session.switchModel({ sessionID, model: FALLBACKS[next.index] });
      switched.set(sessionID, next);
      event.decision = { retry: true, delay: 0 };
    });

    await ctx.session.hook('prompt', async ({ sessionID }) => {
      const state = switched.get(sessionID);
      if (!state) return;
      switched.delete(sessionID);
      // Leave a model the user picked in the meantime alone.
      const { model } = await ctx.session.get({ sessionID });
      if (same(model, FALLBACKS[state.index])) await ctx.session.switchModel({ sessionID, model: state.from });
    });
  }
};
