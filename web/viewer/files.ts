// Reading a picture's bytes for the viewer modes. The route needs the app's
// header (so no other site's page can load a file from this computer), which
// an <img> can't send: the viewers fetch the bytes and show them from memory.

import { api, ApiError, VIEWER_HEADERS } from "../api.ts";

export async function viewerBlob(path: string): Promise<Blob> {
  let res: Response;
  try {
    res = await fetch(api.viewerFileUrl(path), { headers: VIEWER_HEADERS });
  } catch {
    throw new ApiError(0, "Can't reach the notes server");
  }
  if (!res.ok) throw new ApiError(res.status, res.status === 404 ? "That file is gone." : res.statusText);
  return res.blob();
}
