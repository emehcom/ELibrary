import { createContext, useContext, useEffect } from "react";

export type PageRefresh = () => Promise<void>;

export const PageRefreshContext = createContext<
  ((refresh: PageRefresh) => () => void) | null
>(null);

export function usePageRefresh(refresh: PageRefresh) {
  const registerRefresh = useContext(PageRefreshContext);

  useEffect(() => {
    if (!registerRefresh) return;
    return registerRefresh(refresh);
  }, [registerRefresh, refresh]);
}
