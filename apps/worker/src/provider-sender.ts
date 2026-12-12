import { isCloudflareRegion } from "@millionsend/config";
import type { SesSender } from "./handlers/send-email.js";

/**
 * The one SesSender the send lane holds, routing each send by its domain's
 * sending route (domains.region): Cloudflare's lane to the Cloudflare
 * transport, every SES region to SES. A send with no domain row takes the
 * deployment's default route.
 */
export function createProviderSender(opts: {
  defaultRegion: string;
  ses: SesSender;
  cloudflare?: SesSender | undefined;
}): SesSender {
  return {
    sendRaw(params) {
      const region = params.region ?? opts.defaultRegion;
      if (!isCloudflareRegion(region)) return opts.ses.sendRaw({ ...params, region });
      if (!opts.cloudflare) {
        // A Cloudflare domain on a deployment that stopped offering it: the
        // job retries until the operator brings the credentials back.
        return Promise.reject(new Error("Cloudflare sending is not configured on this deployment"));
      }
      return opts.cloudflare.sendRaw(params);
    },
  };
}
