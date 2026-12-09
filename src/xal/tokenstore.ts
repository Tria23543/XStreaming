import {storage, tokenStorage} from '../store/mmkv';
import SisuToken from '../tokens/sisutoken';
import UserToken from '../tokens/usertoken';
import {
  secureGet,
  secureGetDetailed,
  secureSet,
  secureDelete,
} from './securestore';
import {debugFactory} from '../utils/debug';

const log = debugFactory('xal/tokenstore.js');

const STORE_KEY = 'user.tokenstore';

export default class TokenStore {
  _userToken: UserToken | undefined;
  _sisuToken: SisuToken | undefined;
  // Starts at 0 (the "no completed refresh yet" value loadJson also
  // falls back to): the pre-conversion class field read as undefined
  // until the first load, but every caller loads first, and loadJson
  // always assigns — so 0 is the only value ever observed.
  _tokenUpdateTime: number = 0;
  // Bumped by clear() and loadAsync(): an async flow that captured
  // the revision before an await can tell that the store it meant
  // to write to has been emptied or replaced meanwhile, and must
  // not persist into it (a logout racing a silent refresh would
  // otherwise resurrect the login it just cleared).
  _revision = 0;
  // Where the persisted JSON lives (audit P2-01): 'keychain' for the
  // OS-protected store (the goal), 'mmkv' for the legacy plaintext
  // store, used only as a fallback when the keychain is unavailable
  // or a write to it fails — a login must never be lost just because
  // the secure store misbehaved. Starts at 'keychain': loadAsync()
  // confirms or corrects it, and save() flips it on any failure.
  _persistenceMode: 'keychain' | 'mmkv' = 'keychain';
  // Audit A-02: true when the most recent loadAsync() could not
  // READ the keychain at all (every attempt threw), as opposed to
  // reading it and finding no entry. In the failure case the empty
  // in-memory state means "unknown", not "signed out" — callers
  // (the auth layer / UI) can check hasSecureReadFailure() and
  // offer a retry instead of presenting a signed-out state.
  _secureReadFailedOnLoad = false;

  getRevision(): number {
    return this._revision;
  }

  getPersistenceMode(): 'keychain' | 'mmkv' {
    return this._persistenceMode;
  }

  // Audit A-02: whether the last loadAsync() failed to READ the
  // keychain (distinct from finding no entry in it). See the field
  // comment above.
  hasSecureReadFailure(): boolean {
    return this._secureReadFailedOnLoad;
  }

  // Signal that an authoritative writer outside any refresh flow
  // (an interactive login) replaced the store's contents: a refresh
  // that captured the old revision must no longer persist into it.
  // (Not folded into save(): refreshTokens saves twice and would
  // invalidate its own second save.)
  invalidate(): void {
    this._revision += 1;
  }

  // Read the persisted JSON from the MMKV sources: the dedicated
  // token store first, then the legacy default store older versions
  // wrote to. Returns the raw string or null. No migration copy is
  // made here — loadAsync() decides where the value ends up living.
  _readMmkvValue(): string | null {
    try {
      const tokens = tokenStorage.getString(STORE_KEY);
      if (tokens) {
        return tokens;
      }
    } catch {}
    try {
      const legacy = storage.getString(STORE_KEY);
      if (legacy) {
        return legacy;
      }
    } catch {}
    return null;
  }

  // The tokenUpdateTime inside a persisted JSON blob, or 0 when it
  // cannot be determined. Used to decide which of two persisted
  // copies is the live one (see loadAsync): every save() stamps the
  // current time, so the newer stamp is the newer token set.
  _updateTimeOf(json: string): number {
    try {
      const data = JSON.parse(json);
      return data && typeof data.tokenUpdateTime === 'number'
        ? data.tokenUpdateTime
        : 0;
    } catch {
      return 0;
    }
  }

  _deleteMmkvCopies(): void {
    try {
      tokenStorage.delete(STORE_KEY);
    } catch {}
    // Also remove any legacy plaintext copy, or it would be
    // re-migrated on the next launch and resurrect the login after
    // a logout.
    try {
      storage.delete(STORE_KEY);
    } catch {}
  }

  // Async load (audit P2-01): the keychain is tried first; a
  // plaintext MMKV value found instead is migrated into the
  // keychain and the migration is only trusted after a read-back
  // compares equal — only then are the plaintext copies deleted.
  // On any keychain failure the MMKV value stays exactly where it
  // was and the store runs in 'mmkv' mode, so a broken secure store
  // can never cost the user their login.
  async loadAsync(): Promise<boolean> {
    this._revision += 1;
    this._secureReadFailedOnLoad = false;

    // (a) Keychain first: it is authoritative once populated —
    // with one exception. If a previous session fell back to MMKV
    // (keychain write failure) and kept saving there, the MMKV
    // copy is NEWER than the keychain copy, whose refresh token
    // Microsoft has since invalidated. Loading the stale keychain
    // copy and deleting the MMKV one would silently roll the user
    // back to a dead login, so when both copies exist the newer
    // tokenUpdateTime wins: a newer MMKV copy falls through to
    // branch (b), which loads it and re-migrates it.
    // The detailed read (audit A-02) also reports whether the
    // keychain could not be read at all: that outcome is recorded
    // on the store (hasSecureReadFailure) instead of silently
    // looking exactly like "no entry, signed out".
    const secureRead = await secureGetDetailed();
    if (secureRead.readFailed) {
      this._secureReadFailedOnLoad = true;
      log.error(
        '[loadAsync] keychain read failed; any signed-out appearance this launch may be a read failure, not a missing login',
      );
    }
    const secureValue = secureRead.value;
    if (secureValue) {
      const plainValue = this._readMmkvValue();
      const plainIsNewer =
        plainValue !== null &&
        this._updateTimeOf(plainValue) > this._updateTimeOf(secureValue);
      if (!plainIsNewer) {
        this._persistenceMode = 'keychain';
        this.loadJson(secureValue);
        // Hygiene: a plaintext copy left over from before the
        // migration (or a since-healed fallback period) must not
        // linger once the keychain copy is confirmed readable.
        this._deleteMmkvCopies();
        return true;
      }
    }

    // (b) Plaintext MMKV value: load it, then try to migrate it.
    const plainValue = this._readMmkvValue();
    if (plainValue) {
      this.loadJson(plainValue);
      const setResult = await secureSet(plainValue);
      let migrated = false;
      if (setResult && setResult.ok) {
        const readBack = await secureGet();
        migrated = readBack === plainValue;
      }
      if (migrated) {
        this._deleteMmkvCopies();
        this._persistenceMode = 'keychain';
      } else {
        // Keep the MMKV value untouched: it is now the live copy.
        // Error level (audit A-01): release logging keeps only
        // errors, and silently running on the plaintext store is
        // exactly the state that must stay visible there.
        log.error(
          '[loadAsync] keychain migration failed; keeping tokens in plaintext MMKV fallback',
        );
        this._persistenceMode = 'mmkv';
      }
      return true;
    }

    // (c) No data anywhere: default to the keychain. If it is
    // actually unavailable, the first real save() discovers that
    // and falls back to MMKV then (see _writePersisted).
    this._persistenceMode = 'keychain';
    this.loadJson('{}');
    return true;
  }

  // The legacy synchronous load() was deleted (audit A-03): it had
  // no production callers left (loadAsync is the only load path)
  // and it read/wrote the plaintext MMKV store directly, bypassing
  // the keychain — a latent trap for any future caller.

  loadJson(json: string): boolean {
    let jsonData: any = {};
    try {
      jsonData = JSON.parse(json);
    } catch (e) {
      // Corrupted stored data must not hang the login check; treat it as
      // "no tokens" so the user is asked to log in again.
      this._userToken = undefined;
      this._sisuToken = undefined;
      this._tokenUpdateTime = 0;
      return false;
    }

    // A stored string that parses to null/a scalar/an array is just
    // as unusable.
    if (!jsonData || typeof jsonData !== 'object' || Array.isArray(jsonData)) {
      this._userToken = undefined;
      this._sisuToken = undefined;
      this._tokenUpdateTime = 0;
      return false;
    }

    // Reset first so a reused instance never keeps tokens that the newly
    // loaded data no longer contains.
    this._userToken = undefined;
    this._sisuToken = undefined;

    // Only construct token objects from stored fields that are
    // actually objects (audit P5-17): a scalar here (corrupt or
    // hand-edited storage) would otherwise be wrapped as token data
    // and crash the base class's `in` checks downstream.
    if (jsonData.userToken && typeof jsonData.userToken === 'object') {
      this._userToken = new UserToken(jsonData.userToken);
    }

    if (jsonData.sisuToken && typeof jsonData.sisuToken === 'object') {
      this._sisuToken = new SisuToken(jsonData.sisuToken);
    }

    if (jsonData.tokenUpdateTime) {
      this._tokenUpdateTime = jsonData.tokenUpdateTime;
    } else {
      this._tokenUpdateTime = 0;
    }

    return true;
  }

  setUserToken(userToken: UserToken): void {
    const expireDate = new Date();
    // Coerce before adding: a string expires_in ("3600") would
    // concatenate instead (30 + "3600" -> "303600"), landing the stored
    // expiry days in the future so a dead token reads as valid.
    expireDate.setSeconds(
      expireDate.getSeconds() + (Number(userToken.data.expires_in) || 0),
    );

    if (isNaN(expireDate.getTime())) {
      // Only a non-finite/overflowing expires_in reaches this branch
      // (a missing or invalid one coerces to 0 above, stamping
      // expires_on as now — already expired, the safe direction).
      // Keep the raw data instead of throwing on toISOString(); the
      // token will simply read as expired and the refresh path will
      // handle it.
      this._userToken = new UserToken({...userToken.data});
      return;
    }

    this._userToken = new UserToken({
      ...userToken.data,
      expires_on: expireDate.toISOString(),
    });
  }

  getUserToken(): UserToken | undefined {
    return this._userToken;
  }

  // Swap ONLY the refresh token of the stored user token (audit
  // A-12): the MSAL console-transfer exchange can return a rotated
  // refresh token without issuing a new access token, so the stored
  // token's access token and its expires_on must be preserved
  // exactly — setUserToken() would re-stamp the expiry from
  // expires_in and inflate the access token's apparent validity.
  // Returns false when there is no user token to update.
  updateUserRefreshToken(refreshToken: string): boolean {
    if (!this._userToken) {
      return false;
    }
    this._userToken = new UserToken({
      ...this._userToken.data,
      refresh_token: refreshToken,
    });
    return true;
  }

  setSisuToken(sisuToken: SisuToken): void {
    this._sisuToken = new SisuToken(sisuToken.data);
  }

  clearSisuToken(): void {
    this._sisuToken = undefined;
  }

  getSisuToken(): SisuToken | undefined {
    return this._sisuToken;
  }

  getTokenUpdateTime(): number {
    return this._tokenUpdateTime;
  }

  // The one write path behind save()/clearTokenUpdateTime().
  // The keychain is attempted on EVERY save — including while the
  // store is in MMKV fallback mode (audit A-01): a single keychain
  // failure used to stick the process to the plaintext store for
  // its whole lifetime, silently restoring the P2-01 exposure; now
  // the next save retries the secure store and, on success, moves
  // the tokens back and removes the plaintext copies. Only when
  // the keychain write fails does the value land in MMKV, because
  // a rotated refresh token must never be lost — Microsoft has
  // already invalidated the old one by the time a save happens.
  // Fallback entry/recovery is logged at error level: release
  // logging drops warn/info (see utils/debug), and running on the
  // plaintext store must stay visible there. Never throws; returns
  // whether the value landed somewhere durable.
  async _writePersisted(data: string): Promise<boolean> {
    const wasInFallback = this._persistenceMode === 'mmkv';
    const result = await secureSet(data);
    if (result && result.ok) {
      if (wasInFallback) {
        this._persistenceMode = 'keychain';
        log.error(
          '[save] keychain write succeeded again; tokens are back in the secure store and the plaintext copies were removed',
        );
        this._deleteMmkvCopies();
      }
      return true;
    }
    log.error(
      wasInFallback
        ? '[save] keychain write failed again; staying in plaintext MMKV fallback so the login is not lost'
        : '[save] keychain write failed; falling back to plaintext MMKV so the login is not lost',
    );
    this._persistenceMode = 'mmkv';
    try {
      tokenStorage.set(STORE_KEY, data);
      // The keychain may still hold the PREVIOUS token set: if
      // it lingered, the next loadAsync could resurrect it (its
      // refresh token is already invalidated once this save's
      // rotation lands). Delete it now that the MMKV copy is
      // safely written; loadAsync's newer-copy comparison is the
      // second line of defence. Best-effort — secureDelete never
      // rejects.
      await secureDelete();
      return true;
    } catch (e: any) {
      // Message only, never the data or the whole error object.
      log.error('[save] MMKV write failed:', e?.message || e);
      return false;
    }
  }

  // Returns a Promise and NEVER throws (audit P5-08): save() runs
  // mid-refresh, right after Microsoft rotated the refresh token,
  // so an exception escaping from here would abort the flow and
  // strand the new token in memory only, with the now-dead old
  // token still on disk. The promise resolves with the persistence
  // result (audit A-04): false means BOTH stores failed and the
  // tokens live only in memory — rotation points check it and
  // surface the failure instead of proceeding as if persisted.
  // Callers that do not care may ignore the resolved value exactly
  // as before.
  async save(options?: {advanceUpdateTime?: boolean}): Promise<boolean> {
    try {
      // The intermediate save in a token refresh passes
      // {advanceUpdateTime: false}: it persists a PARTIAL refresh, and
      // stamping the update time would make the freshness check treat
      // that incomplete refresh as a completed one.
      if (!options || options.advanceUpdateTime !== false) {
        this._tokenUpdateTime = Date.now();
      }
      const data = JSON.stringify({
        userToken: this._userToken?.data,
        sisuToken: this._sisuToken?.data,
        tokenUpdateTime: this._tokenUpdateTime,
      });

      return await this._writePersisted(data);
    } catch (e: any) {
      log.error('[save] failed:', e?.message || e);
      return false;
    }
  }

  clear(): Promise<{ok: boolean}> {
    this._revision += 1;
    try {
      tokenStorage.delete(STORE_KEY);
    } catch (e: any) {
      log.error('[clear] MMKV delete failed:', e?.message || e);
    }
    // Also remove any legacy plaintext copy, or it would be re-migrated
    // on the next launch and resurrect the login after a logout.
    try {
      storage.delete(STORE_KEY);
    } catch (e) {}

    this._userToken = undefined;
    this._sisuToken = undefined;
    this._tokenUpdateTime = 0;

    // The keychain copy is the authoritative one in keychain mode:
    // delete it too, or the "cleared" login would come straight
    // back on the next loadAsync(). Returned so async callers may
    // await it; existing sync callers simply ignore the promise
    // (secureDelete never rejects).
    return secureDelete();
  }

  // Drop only the in-memory tokens (audit P1-04): no storage writes,
  // so the persisted login survives for the next launch while this
  // session stops acting on it (used by Authentication.clearSession
  // on logout, where durable storage is cleared separately).
  clearInMemory(): void {
    this._revision += 1;
    this._userToken = undefined;
    this._sisuToken = undefined;
    this._tokenUpdateTime = 0;
  }

  // Same never-throw treatment as save() (audit P5-08), persisted
  // through the same write path without advancing the update time.
  async clearTokenUpdateTime(): Promise<void> {
    try {
      this._tokenUpdateTime = 0;
      const data = JSON.stringify({
        userToken: this._userToken?.data,
        sisuToken: this._sisuToken?.data,
        tokenUpdateTime: 0,
      });

      await this._writePersisted(data);
    } catch (e: any) {
      log.error('[clearTokenUpdateTime] failed:', e?.message || e);
    }
  }

  hasValidAuthTokens(): boolean {
    if (this._userToken) {
      if (!this._userToken.isValid()) {
        return false;
      }
    } else {
      return false;
    }

    if (this._sisuToken) {
      if (!this._sisuToken.isValid()) {
        return false;
      }
    } else {
      return false;
    }

    return true;
  }
}
