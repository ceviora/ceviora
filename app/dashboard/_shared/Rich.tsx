import { Fragment, type ReactNode } from 'react';

const TOKEN = /<(code|strong)>(.*?)<\/\1>|\{(\w+)\}/g;

/**
 * 辞書の文言を要素にする。`<code>…</code>` と `<strong>…</strong>`（入れ子なし）は要素に、`{name}` は slots の
 * 要素に置き換える。文言は静的な辞書の値だけを渡す（外から来た文字列は slots に入れ、ここでは解釈しない）。
 */
export function Rich({
  text,
  slots = {},
}: {
  text: string;
  slots?: Record<string, ReactNode>;
}) {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const index = match.index ?? 0;
    if (index > last) parts.push(text.slice(last, index));
    const [whole, tag, inner, key] = match;
    if (tag === 'code')
      parts.push(
        <code key={index} className="font-mono">
          {inner}
        </code>
      );
    else if (tag === 'strong') parts.push(<strong key={index}>{inner}</strong>);
    else if (key !== undefined && Object.hasOwn(slots, key))
      parts.push(<Fragment key={index}>{slots[key]}</Fragment>);
    else parts.push(whole);
    last = index + whole.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
