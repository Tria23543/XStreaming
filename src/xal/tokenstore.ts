import {storage, tokenStorage} from '../store/mmkv';
import SisuToken from '../tokens/sisutoken';
import UserToken from '../tokens/usertoken';
import {secureGet, secureSet, secureDelete} from './securestore';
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
  // Bumped by clear() and load(): an async flow that captured the
  // revision before an await can tell that the store it meant to
  // write to has been emptied or replaced meanwhile, and must not
  // persist into it (a logout racing a silent refresh would
  // otherwise resurrect the login it just cleared).
  _revision = 0;
  // Where the persisted JSON lives (audit P2-01): 'keychain' for the
  // OS-protected store (the goal), 'mmkv' for the legacy plaintext
  // store, used only as a fallback when the keychain is unavailable
  // or a write to it fails — a login must never be lost just because
  // the secure store misbehaved. Starts at 'keychain': loadAsync()
  // confirms or corrects it, and save() flips it on any failure.
  _persistenceMode: 'keychain' | 'mmkv' = 'keychain';
  // Set once loadAsync() has completed. The sync load() must never
  // re-read MMKV after that: the keychain is authoritative then, and
  // an MMKV reload would wipe the keychain-loaded in-memory tokens.
  _loadedAsync = false;

  getRevision(): number {
    return this._revision;
  }

  getPersistenceMode(): 'keychain' | 'mmkv' {
    return this._persistenceMode;
  }

  // Signal that an authoritative writer outside any refresh flow
  // (an interactive login) replaced the store's contents: a refresh
  // that captured the old revision must no longer persist into it.
  // (Not folded into save(): refreshTokens saves twice and would
  // invalidate its own second save.)
  invalidate(): void {
    this._revision += 1;
  }

  // Read the persisted JSON from the MMKV sources exactly as the
  // legacy load() does: the dedicated token store first, then the
  // legacy default store older versions wrote to. Returns the raw
  // string or null. No migration copy is made here — loadAsync()
  // decides where the value ends up living.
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

    // (a) Keychain first: it is authoritative once populated —
    // with one exception. If a previous session fell back to MMKV
    // (keychain write failure) and kept saving there, the MMKV
    // copy is NEWER than the keychain copy, whose refresh token
    // Microsoft has since invalidated. Loading the stale keychain
    // copy and deleting the MMKV one would silently roll the user
    // back to a dead login, so when both copies exist the newer
    // tokenUpdateTime wins: a newer MMKV copy falls through to
    // branch (b), which loads it and re-migrates it.
    const secureValue = await secureGet();
    if (secureValue) {
      const plainValue = this._readMmkvValue();
      const plainIsNewer =
        plainValue !== null &&
        this._updateTimeOf(plainValue) > this._updateTimeOf(secureValue);
      if (!plainIsNewer) {
        this._persistenceMode = 'keychain';
        this._loadedAsync = true;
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
        log.warn(
          '[loadAsync] keychain migration failed; keeping tokens in MMKV',
        );
        this._persistenceMode = 'mmkv';
      }
      this._loadedAsync = true;
      return true;
    }

    // (c) No data anywhere: default to the keychain. If it is
    // actually unavailable, the first real save() discovers that
    // and falls back to MMKV then (see _writePersisted).
    this._persistenceMode = 'keychain';
    this._loadedAsync = true;
    this.loadJson('{}');
    return true;
  }

  load(): boolean {
    // Once loadAsync() has run, the keychain is authoritative and
    // the in-memory tokens already reflect it: a sync reload must
    // never wipe that state by re-reading (possibly empty) MMKV.
    if (this._loadedAsync) {
      return true;
    }
    this._revision += 1;
    let tokens = null;
    try {
      tokens = tokenStorage.getString(STORE_KEY);
    } catch {}
    if (!tokens) {
      // Migrate tokens saved by older versions in the plaintext store.
      try {
        const legacy = storage.getString(STORE_KEY);
        if (legacy) {
          tokenStorage.set(STORE_KEY, legacy);
          storage.delete(STORE_KEY);
          tokens = legacy;
        }
      } catch {}
    }
    this.loadJson(tokens || '{}');

    return true;
  }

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
  // Keychain mode writes there first; on failure it falls back to
  // the MMKV store and flips the mode, because a rotated refresh
  // token must never be lost — Microsoft has already invalidated
  // the old one by the time a save happens. Never throws; returns
  // whether the value landed somewhere durable.
  async _writePersisted(data: string): Promise<boolean> {
    let fellBackToMmkv = false;
    if (this._persistenceMode === 'keychain') {
      const result = await secureSet(data);
      if (result && result.ok) {
        return true;
      }
      log.warn(
        '[save] keychain write failed; falling back to MMKV so the login is not lost',
      );
      this._persistenceMode = 'mmkv';
      fellBackToMmkv = true;
    }
    try {
      tokenStorage.set(STORE_KEY, data);
      if (fellBackToMmkv) {
        // The keychain may still hold the PREVIOUS token set: if
        // it lingered, the next loadAsync could resurrect it (its
        // refresh token is already invalidated once this save's
        // rotation lands). Delete it now that the MMKV copy is
        // safely written; loadAsync's newer-copy comparison is the
        // second line of defence. Best-effort — secureDelete never
        // rejects.
        await secureDelete();
      }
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
  // token still on disk.
  async save(options?: {advanceUpdateTime?: boolean}): Promise<void> {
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

      await this._writePersisted(data);
    } catch (e: any) {
      log.error('[save] failed:', e?.message || e);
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
