import { useEffect, useState } from "react";
import { colorOf, initials, useAvatarUrl, useGuildIconUrl } from "../images";
import "./Avatar.css";

/** A person's picture as a plain circle, or their initials on their colour when there is none. */
export function Avatar({ userId, name, hash, size = 24 }: { userId: string; name: string; hash: string | null; size?: 16 | 24 | 32 | 48 }) {
  const url = useAvatarUrl(userId, hash);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  const style = { width: size, height: size, fontSize: Math.round(size * 0.42) };
  if (url && !failed) return <img className="avatar" src={url} alt="" style={style} onError={() => setFailed(true)} />;
  return (
    <span className="avatar avatar--initials" aria-hidden="true" style={{ ...style, background: colorOf(userId) }}>
      {initials(name)}
    </span>
  );
}

/** A server's icon at 16 px, or nothing until it is downloaded. */
export function GuildIcon({ guildId }: { guildId: string | null }) {
  const url = useGuildIconUrl(guildId);
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [url]);
  if (!url || failed) return null;
  return <img className="guild-icon" src={url} alt="" onError={() => setFailed(true)} />;
}
