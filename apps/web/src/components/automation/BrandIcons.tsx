import { useId } from "react";

// LinkedIn, Instagram, Meta and Google marks for the Automation section (ENABLE_AUTOMATION): the sidebar items and the
// pages; WhatsApp and mail marks for the WhatsApp / Email page headers.
// Drawn here (not in components/icons.tsx) so the shared icon set is unchanged. Brand colours: LinkedIn blue
// #0A66C2; Instagram's gradient for the mark, and its red #E4405F for buttons.

export type Brand = "linkedin" | "instagram";

export const BRAND_COLOR: Record<Brand, string> = { linkedin: "#0A66C2", instagram: "#E4405F" };
export const BRAND_NAME: Record<Brand, string> = { linkedin: "LinkedIn", instagram: "Instagram" };

/** The ad pages' marks (Meta Ads, Google Ads): UI only, kept out of `Brand` so AutomationPlatform is unchanged. */
export type AdBrand = "meta" | "google";
/** The WhatsApp and Email pages' marks: the same coloured square + white mark as their sidebar items (SidebarIcons). */
export type ChannelBrand = "whatsapp" | "mail";

/** White marks on a 24x24 grid, shared with the sidebar badges (SidebarIcons). */
export const CHANNEL_MARK: Record<ChannelBrand, { color: string; path: string }> = {
  whatsapp: {
    color: "#25D366",
    path: "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 01-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 01-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 012.893 6.994c-.003 5.45-4.437 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0012.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 005.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 00-3.48-8.413Z",
  },
  mail: {
    color: "#EA4335",
    path: "M24 5.457v13.909c0 .904-.732 1.636-1.636 1.636h-3.819V11.73L12 16.64l-6.545-4.91v9.273H1.636A1.636 1.636 0 0 1 0 19.366V5.457c0-2.023 2.309-3.178 3.927-1.964L5.455 4.64 12 9.548l6.545-4.91 1.528-1.145C21.69 2.28 24 3.434 24 5.457z",
  },
};

export function BrandIcon({ brand, size = 18, className }: { brand: Brand | AdBrand | ChannelBrand; size?: number; className?: string }) {
  const gradientId = `ig-${useId().replace(/:/g, "")}`;
  if (brand === "whatsapp" || brand === "mail") {
    const m = CHANNEL_MARK[brand];
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} focusable="false">
        <rect width="24" height="24" rx="6.5" fill={m.color} />
        <path fill="#fff" d={m.path} transform="translate(5.5 5.5) scale(0.54)" />
      </svg>
    );
  }
  if (brand === "meta") {
    // Meta's infinity mark, Meta blue #0081FB.
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} focusable="false">
        <path
          fill="#0081FB"
          d="M6.915 4.03c-1.968 0-3.683 1.28-4.871 3.113C.704 9.208 0 11.883 0 14.449c0 .706.07 1.369.21 1.973a6.624 6.624 0 0 0 .265.86 5.297 5.297 0 0 0 .371.761c.696 1.159 1.818 1.927 3.593 1.927 1.497 0 2.633-.671 3.965-2.444.76-1.012 1.144-1.626 2.663-4.32l.756-1.339.186-.325c.061.1.121.196.183.3l2.152 3.595c.724 1.21 1.665 2.556 2.47 3.314 1.046.987 1.992 1.22 3.06 1.22 1.075 0 1.876-.355 2.455-.843a3.743 3.743 0 0 0 .81-.973c.542-.939.861-2.127.861-3.745 0-2.72-.681-5.357-2.084-7.45-1.282-1.912-2.957-2.93-4.716-2.93-1.047 0-2.088.467-3.053 1.308-.652.57-1.257 1.29-1.82 2.05-.69-.875-1.335-1.547-1.958-2.056-1.182-.966-2.315-1.303-3.454-1.303zm10.16 2.053c1.147 0 2.188.758 2.992 1.999 1.132 1.748 1.647 4.195 1.647 6.4 0 1.548-.368 2.9-1.839 2.9-.58 0-1.027-.23-1.664-1.004-.496-.601-1.343-1.878-2.832-4.358l-.617-1.028a44.908 44.908 0 0 0-1.255-1.98c.07-.109.141-.224.211-.327 1.12-1.667 2.118-2.602 3.358-2.602zm-10.201.553c1.265 0 2.058.791 2.675 1.446.307.327.737.871 1.234 1.579l-1.02 1.566c-.757 1.163-1.882 3.017-2.837 4.338-1.191 1.649-1.81 1.817-2.486 1.817-.524 0-1.038-.237-1.383-.794-.263-.426-.464-1.13-.464-2.046 0-2.221.63-4.535 1.66-6.088.454-.687.964-1.226 1.533-1.533a2.264 2.264 0 0 1 1.088-.285z"
        />
      </svg>
    );
  }
  if (brand === "google") {
    // Google's four-colour "G".
    return (
      <svg width={size} height={size} viewBox="0 0 48 48" aria-hidden="true" className={className} focusable="false">
        <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
        <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
        <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
        <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
      </svg>
    );
  }
  if (brand === "linkedin") {
    return (
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} focusable="false">
        <rect x="2" y="2" width="20" height="20" rx="3.5" fill={BRAND_COLOR.linkedin} />
        <circle cx="7.4" cy="7.3" r="1.55" fill="#fff" />
        <rect x="6" y="9.7" width="2.8" height="8.3" rx="0.3" fill="#fff" />
        <path d="M10.7 9.7h2.65v1.15c.42-.72 1.4-1.38 2.85-1.38 2.62 0 3.3 1.6 3.3 3.95V18h-2.8v-4.05c0-1-.2-1.95-1.45-1.95-1.27 0-1.75.93-1.75 1.98V18h-2.8z" fill="#fff" />
      </svg>
    );
  }
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" className={className} focusable="false" fill="none">
      <defs>
        <linearGradient id={gradientId} x1="3" y1="21" x2="21" y2="3" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FEDA75" />
          <stop offset="0.3" stopColor="#FA7E1E" />
          <stop offset="0.55" stopColor="#D62976" />
          <stop offset="0.8" stopColor="#962FBF" />
          <stop offset="1" stopColor="#4F5BD5" />
        </linearGradient>
      </defs>
      <rect x="3" y="3" width="18" height="18" rx="5.2" stroke={`url(#${gradientId})`} strokeWidth="2.2" />
      <circle cx="12" cy="12" r="4.1" stroke={`url(#${gradientId})`} strokeWidth="2.2" />
      <circle cx="17.3" cy="6.7" r="1.25" fill={`url(#${gradientId})`} />
    </svg>
  );
}
