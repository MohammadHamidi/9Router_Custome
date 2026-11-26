import { SOLAR_NAME, SOLAR_BODY } from "@/shared/icons/solarIcons";

// Material names whose glyph points somewhere: they flip in right-to-left layouts.
const MIRRORED = new Set([
  "arrow_forward", "arrow_back", "chevron_right", "chevron_left", "send", "logout", "login",
  "input", "output", "open_in_new", "playlist_add",
]);

/**
 * One icon language (Korsi R4): Solar, in two families.
 *   variant="linear" (default)  controls, rows, menus, buttons
 *   variant="duo"               the icon that identifies a card, section, nav item or empty state
 * Sized by font-size like the old Material spans (text-[18px] etc.), coloured by currentColor.
 * A name with no Solar mapping falls back to the Material font so nothing ever renders blank.
 */
export default function Icon({ name, variant = "linear", className = "", ...rest }) {
  const solar = SOLAR_NAME[name];
  const body = solar && SOLAR_BODY[solar]?.[variant === "duo" ? "d" : "l"];
  if (!body) {
    return <span className={`material-symbols-outlined ${className}`} {...rest}>{name}</span>;
  }
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      aria-hidden="true"
      focusable="false"
      className={`ui-icon inline-block shrink-0 ${MIRRORED.has(name) ? "rtl:-scale-x-100 " : ""}${className}`}
      dangerouslySetInnerHTML={{ __html: body }}
      {...rest}
    />
  );
}
