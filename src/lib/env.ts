import { getMamToken } from "./mam-token";

export const getEnvVariable = (key: string): string => {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Missing environment variable: ${key}`);
  }
  return value;
};

export const getOptionalEnvVariable = (key: string): string | undefined => {
  const value = process.env[key];
  return value && value.length > 0 ? value : undefined;
};

/** Base URL of the MAM site. Overridable so tests can point at a mock. */
export const getMamBaseUrl = (): string =>
  (getOptionalEnvVariable("MAM_BASE_URL") ?? "https://www.myanonamouse.net").replace(
    /\/+$/,
    "",
  );

/** Dynamic-seedbox keepalive endpoint. Overridable so tests can point at a mock. */
export const getMamSeedboxUrl = (): string =>
  getOptionalEnvVariable("MAM_SEEDBOX_URL") ??
  "https://t.myanonamouse.net/json/dynamicSeedbox.php";

export const getServerEnvVariables = () => {
  return {
    MAM_TOKEN: getMamToken(),
    TRANSMISSION_URL: getEnvVariable("TRANSMISSION_URL"),
    AUDIOBOOK_DESTINATION_PATH: getEnvVariable("AUDIOBOOK_DESTINATION_PATH"),
    EBOOK_DESTINATION_PATH: getEnvVariable("EBOOK_DESTINATION_PATH"),
  };
};

/** Strip trailing slashes so URLs can be joined with a single "/". */
const trimSlash = (url: string): string => url.replace(/\/+$/, "");

/** Prowlarr (Usenet search). Both must be set for Usenet results to appear. */
export const getProwlarrConfig = (): { url: string; apiKey: string } | undefined => {
  const url = getOptionalEnvVariable("PROWLARR_URL");
  const apiKey = getOptionalEnvVariable("PROWLARR_API_KEY");
  return url && apiKey ? { url: trimSlash(url), apiKey } : undefined;
};

/** SABnzbd (Usenet downloads). Both must be set for Usenet grabs to work. */
export const getSabnzbdConfig = (): { url: string; apiKey: string; category: string } | undefined => {
  const url = getOptionalEnvVariable("SABNZBD_URL");
  const apiKey = getOptionalEnvVariable("SABNZBD_API_KEY");
  return url && apiKey
    ? { url: trimSlash(url), apiKey, category: getOptionalEnvVariable("SABNZBD_CATEGORY") ?? "books" }
    : undefined;
};

export const getHardcoverApiKey = (): string | undefined => getOptionalEnvVariable("HARDCOVER_API_KEY");

/** Finished Usenet audiobooks become one tagged m4b unless FINALIZE_M4B=false. */
export const isFinalizeM4bEnabled = (): boolean =>
  (getOptionalEnvVariable("FINALIZE_M4B") ?? "true").toLowerCase() !== "false";
