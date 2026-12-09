import React from 'react';
import {loadStartupSnapshot, StartupSnapshot} from '../store/startupSnapshot';

// P6-12 extraction (pure move from Home.jsx): the cold-start
// snapshot hydration. The persisted snapshot (see
// store/startupSnapshot) is read ONCE, synchronously, before the
// first render: loadStartupSnapshot only returns data when a
// session marker attests a stored session for the SAME account,
// so what hydrates here is provably the stored account's own
// last-known profile + consoles. First paint is then local — the
// auth chain runs in the background and fresh data swaps in when
// it lands (Home's completion path). The read is a pure function
// of storage, so re-renders re-reading it are harmless; the ref
// keeps the first result authoritative for the mount.
export function useStartupSnapshot(): StartupSnapshot | null {
  const snapshotRef = React.useRef<StartupSnapshot | null | undefined>(
    undefined,
  );
  if (snapshotRef.current === undefined) {
    snapshotRef.current = loadStartupSnapshot();
  }
  return snapshotRef.current;
}
