/**
 * 截图前注入的脱敏脚本：把真实的微博昵称、UID、本机路径替换成示例值。
 * 直接改 DOM，不触发 React 状态更新，所以不会写盘。
 */
const MAP = {
  '昵称是小洪': '示例用户',
  '1853948645': '1000000000',
  'C:\\tmp\\WeiboSpider': 'D:\\Weibo\\示例博主',
  'C:\\MyDocument\\OneDrive\\图片\\WeiboSpider': 'D:\\Weibo\\示例博主'
}

export const REDACT = `(() => {
  const MAP = ${JSON.stringify(MAP)};
  const entries = Object.entries(MAP);
  const walk = (node) => {
    if (node.nodeType === 3) {
      let text = node.nodeValue;
      let hit = false;
      for (const [from, to] of entries) {
        if (text.includes(from)) { text = text.split(from).join(to); hit = true; }
      }
      if (hit) node.nodeValue = text;
      return;
    }
    if (node.nodeType !== 1) return;
    for (const child of [...node.childNodes]) walk(child);
  };
  walk(document.body);
  for (const input of document.querySelectorAll('input')) {
    for (const [from, to] of entries) {
      if (input.value && input.value.includes(from)) input.value = to;
    }
  }
  return 'redacted';
})()`
