import {createStore} from 'redux';

const initialState = {
  isLogined: false,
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
      return {...state, isLogined: action.payload};
    case 'RESET_SESSION':
      // P1-04: logout must clear the in-memory session slices too,
      // not just durable storage — otherwise the old session stays
      // fully usable until the restart lands. Profile/redirect are
      // left alone (they are not session credentials).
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
