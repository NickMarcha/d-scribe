import { useEffect, useState } from "react";
import { setSetting, useSetting } from "../settingsStore";

/**
 * A number setting. Keeps what you type while it isn't a valid number yet, saves each valid
 * value, and shows the saved value again when you leave the field.
 */
export function NumberSetting({
  id,
  settingKey,
  fallback,
  min,
  max,
  step,
  parse = (text) => parseInt(text, 10),
}: {
  id: string;
  settingKey: string;
  fallback: number;
  min?: number;
  max?: number;
  step?: number;
  parse?: (text: string) => number;
}) {
  const saved = useSetting<number>(settingKey) ?? fallback;
  const [text, setText] = useState(String(saved));
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    if (!editing) setText(String(saved));
  }, [saved, editing]);

  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      step={step}
      value={text}
      onFocus={() => setEditing(true)}
      onBlur={() => setEditing(false)}
      onChange={(e) => {
        setText(e.target.value);
        const n = parse(e.target.value);
        if (Number.isFinite(n) && (min === undefined || n >= min) && (max === undefined || n <= max)) setSetting(settingKey, n);
      }}
    />
  );
}
