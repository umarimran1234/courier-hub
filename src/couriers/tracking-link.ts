import { Courier } from '@prisma/client';

/**
 * Where a customer can follow a parcel on the courier's own website.
 *
 * The couriers' API documents do not give these addresses. The formats below come from the merchant (links the couriers
 * themselves use for shipped parcels) and from the couriers' public sites:
 *  - M&P:      https://www.mulphilog.com/tracking/<CN>. The merchant's real link; a sample parcel from M&P's API manual
 *              showed its real history there too.
 *  - Trax:     the official page is https://sonic.pk/tracking (the live platform named in Trax's API PDF). It only has a
 *              form, so the number cannot go in the link and the customer must paste it. https://traxtracking.pk/track/<TN>
 *              does take the number, but it calls itself an independent third-party site, not Trax, so it is NOT used.
 *  - Leopards: https://pk.leopardscourier.com/shipment_tracking_view?cn_number=<CN>. Merchant's link; also in the site's script.
 *  - PostEx:   https://postex.pk/tracking?cn=<CN>. Merchant's link.
 *  - TCS:      https://www.tcsexpress.com/track/<CN>. Merchant's link.
 * `verified` is true only where we have seen the page show a real parcel. The Leopards, PostEx and TCS pages load, but they
 * build their content with scripts, so they stay false until a parcel we ship ourselves is opened through the link.
 * Any other courier returns null. Callers must then show the tracking number alone and never guess a link.
 */
export interface TrackingLink {
  url: string;
  /** true: the number is inside the link, so it opens that parcel. false: the page opens empty and the number is typed in. */
  includesNumber: boolean;
  /** true: opened and seen working. false: built from the courier's site code, not yet seen with a real parcel. */
  verified: boolean;
}

type Rule = { build: (tn: string) => string; includesNumber: boolean; verified: boolean };

const RULES: Partial<Record<Courier, Rule>> = {
  MNP: { build: (tn) => `https://www.mulphilog.com/tracking/${encodeURIComponent(tn)}`, includesNumber: true, verified: true },
  TRAX: { build: () => 'https://sonic.pk/tracking', includesNumber: false, verified: true },
  LEOPARDS: {
    build: (tn) => `https://pk.leopardscourier.com/shipment_tracking_view?cn_number=${encodeURIComponent(tn)}`,
    includesNumber: true,
    verified: false,
  },
  POSTEX: { build: (tn) => `https://postex.pk/tracking?cn=${encodeURIComponent(tn)}`, includesNumber: true, verified: false },
  TCS: { build: (tn) => `https://www.tcsexpress.com/track/${encodeURIComponent(tn)}`, includesNumber: true, verified: false },
};

export function trackingLink(courier: Courier, trackingNumber: string): TrackingLink | null {
  const rule = RULES[courier];
  const tn = (trackingNumber ?? '').trim();
  if (!rule || !tn) return null;
  return { url: rule.build(tn), includesNumber: rule.includesNumber, verified: rule.verified };
}
