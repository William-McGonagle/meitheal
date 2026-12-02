import { useCallback, useEffect, useState } from 'react';

export function useAsync<T>(load: () => Promise<T>, deps: unknown[]) {
  const [value, setValue] = useState<{ data?: T; error?: Error; loading: boolean }>({
    loading: true,
  });
  const reload = useCallback(() => {
    setValue((v) => ({ ...v, loading: true }));
    load().then(
      (data) => setValue({ data, loading: false }),
      (error: Error) => setValue({ error, loading: false }),
    );
  }, deps);
  useEffect(reload, [reload]);
  return { ...value, reload };
}
