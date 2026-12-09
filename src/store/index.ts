import {createStore} from 'redux';

const initialState = {
  isLogined: false,
  // v6.3.27: true once any sign-in check has CONCLUDED this run
  // (either way). isLogined alone cannot distinguish "not checked
  // yet" (its initial false) from "checked and definitively out" —
  // the Cloud tab's pre-token cache serve needs exactly that
  // distinction to drop a served catalogue when the session turns
  // out to be dead. Set by every SET_LOGIN dispatch; reset with
  // the session.
  authChecked: false,
  streamingTokens: {},
  webToken: {},
  authentication: null,
  redirect: null,
  profile: {},
};

const reducer = (state = initialState, action: any) => {
  switch (action.type) {
    case 'SET_STREAMING_TOKEN':
      return {...state, streamingTokens: action.payload};
    case 'SET_WEB_TOKEN':
      return {...state, webToken: action.payload};
    case 'SET_AUTHENTICATION':
      return {...state, authentication: action.payload};
    case 'SET_REDIRECT':
      return {...state, redirect: action.payload};
    case 'SET_PROFILE':
      return {...state, profile: action.payload};
    case 'SET_LOGIN':
      return {...state, isLogined: action.payload, authChecked: true};
    case 'RESET_SESSION':
      // P1-04: logout must clear the in-memory session slices too,
      // not just durable storage — otherwise the old session stays
      // fully usable until the restart lands. Profile/redirect are
      // left alone (they are not session credentials).
      // B-6: authChecked is PRESERVED, not reset. RESET_SESSION is
      // dispatched from exactly one site (Settings logout), where a
      // check HAS concluded — the user was signed in and chose to
      // sign out — and the app restarts ~1 s later anyway. Resetting
      // it hid the Cloud tab's signed-out view for that second (the
      // view is gated on a concluded check), a flicker with no
      // information in it: nothing about the conclusion changed.
      return {
        ...state,
        streamingTokens: initialState.streamingTokens,
        webToken: initialState.webToken,
        isLogined: initialState.isLogined,
        authentication: initialState.authentication,
      };
    default:
      return state;
  }
};

const store = createStore(reducer);

export default store;
