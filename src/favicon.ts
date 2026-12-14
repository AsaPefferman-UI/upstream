const LIGHT_FAVICON = `${import.meta.env.BASE_URL}favicon.svg`;
const DARK_FAVICON = `${import.meta.env.BASE_URL}favicon-dark.svg`;
const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

export function initFavicon(): () => void {
  const link = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
  if (!link) return () => {};

  const darkMode = window.matchMedia(DARK_MEDIA_QUERY);
  const sync = () => {
    link.href = darkMode.matches ? DARK_FAVICON : LIGHT_FAVICON;
  };

  sync();
  darkMode.addEventListener("change", sync);
  return () => darkMode.removeEventListener("change", sync);
}
