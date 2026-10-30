// 端末の出力と時刻を、画面に出す文字にする道具（プラグインで共有する）。

/** 端末の飾り（色・カーソル移動など）を落とす。Claude Code は空白をカーソルの横移動（ESC[nG）で描くので、空白に戻す */
export const plain = (s: string): string =>
  s
    .replace(/\x1b\[\d*G/g, ' ')
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?>]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[78=>]/g, '')
    .replace(/\r/g, '');

/** 画面の終わりの数行。トークンらしきものは伏せる */
export const tail = (s: string): string =>
  s
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-…（伏せた）')
    .replace(/\bsk-[A-Za-z0-9_-]{16,}/g, 'sk-…（伏せた）')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(-8)
    .join('\n');

/** 時刻を、画面に出す短い文字にする（20時間以内なら時刻だけ） */
export function clockText(d: Date): string {
  const hm = d.toLocaleTimeString('ja-JP', { hour: 'numeric', minute: '2-digit', hour12: false });
  return d.getTime() - Date.now() < 20 * 3600_000 ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
