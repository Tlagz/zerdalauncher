import { useEffect, useState } from 'react';

/**
 * Keeps the last value around for `ms` after it's gone, so an element can play
 * its exit animation. Returns [value to render, is it leaving].
 */
export function useLinger<T>(value: T | null, ms: number): [T | null, boolean] {
  const [last, setLast] = useState(value);
  useEffect(() => {
    if (value) {
      setLast(value);
      return;
    }
    const id = setTimeout(() => setLast(null), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return [value ?? last, !value && !!last];
}
