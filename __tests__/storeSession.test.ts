// B-6 (audit v6.3.28, Informational): RESET_SESSION must preserve
// authChecked. The action is dispatched from exactly one site —
// Settings.jsx logout — where a sign-in check HAS concluded (the
// user was signed in), and the app restarts ~1 s later. Resetting
// authChecked to false hid the Cloud tab's signed-out view for
// that second, for no reason: the conclusion did not change.
//
// No existing suite covered the session reducer (appRender and
// startupSnapshot exercise it only through the full App), so this
// small suite drives the real store directly. The store is a
// module singleton: the tests below run in order against it, each
// leaving it in the state the next one documents.

const store = require('../src/store').default;

describe('session store RESET_SESSION (B-6)', () => {
  it('starts unconcluded: authChecked false before any check', () => {
    expect(store.getState().authChecked).toBe(false);
    expect(store.getState().isLogined).toBe(false);
  });

  it('SET_LOGIN records the conclusion', () => {
    store.dispatch({type: 'SET_LOGIN', payload: true});
    expect(store.getState().isLogined).toBe(true);
    expect(store.getState().authChecked).toBe(true);
  });

  it('RESET_SESSION clears the session slices but preserves authChecked', () => {
    store.dispatch({
      type: 'SET_STREAMING_TOKEN',
      payload: {xCloudToken: {fake: 'cloud'}},
    });
    store.dispatch({type: 'SET_WEB_TOKEN', payload: {fake: 'web'}});
    store.dispatch({type: 'SET_AUTHENTICATION', payload: {fake: 'auth'}});

    store.dispatch({type: 'RESET_SESSION'});

    const state = store.getState();
    // The P1-04 half: credentials and login state are gone.
    expect(state.isLogined).toBe(false);
    expect(state.streamingTokens).toEqual({});
    expect(state.webToken).toEqual({});
    expect(state.authentication).toBeNull();
    // The B-6 half: the check's conclusion survives the reset, so
    // the signed-out view stays up until the restart lands.
    expect(state.authChecked).toBe(true);
  });

  it('a later SET_LOGIN false keeps authChecked true (concluded signed-out)', () => {
    store.dispatch({type: 'SET_LOGIN', payload: false});
    expect(store.getState().isLogined).toBe(false);
    expect(store.getState().authChecked).toBe(true);
  });
});
