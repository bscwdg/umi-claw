// collector/sources/baidu.mjs —— 百度热搜「官方公开榜单 JSON 直连」adapter
//
// 端点 top.baidu.com/api/board 是热榜页面（top.baidu.com/board）同源使用的公开 JSON：
// 免鉴权、免 Cookie，词条在 data.cards[*].content（word / hotScore / index / rawUrl）。
// 与头条/B站直连同口径：只取公开榜单，不登录、不碰任何签名接口（v1.32 供给线）。

import { fetchJson, makeItem, finalizeItems, pickFirst } from './util.mjs'

export const BAIDU_DEFAULT_URL = 'https://top.baidu.com/api/board?platform=pc&tab=realtime'

export async function collectBaidu(opts) {
  const url = opts.url || BAIDU_DEFAULT_URL
  const json = await fetchJson(url, opts.timeoutMs, {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
    referer: 'https://top.baidu.com/board?tab=realtime'
  })
  const cards = json && json.data && Array.isArray(json.data.cards) ? json.data.cards : []
  const rows = []
  for (const card of cards) {
    if (card && Array.isArray(card.content)) rows.push(...card.content)
  }
  if (!rows.length) throw new Error('data.cards[].content 为空')
  const items = rows.map(function (row) {
    return makeItem({
      // 不同 card 的标题字段不一致（热搜 word / 话题 query / 榜单 name），按序兜底
      title: pickFirst(row.word, row.query, row.title, row.name),
      heat: pickFirst(row.hotScore, row.hot),
      // 名次交给 finalizeItems 在「过滤空标题」之后补 1..N：
      // 百度 index 是 0-based 且空条目会造成空洞，不能直接当名次用。
      rank: null,
      url: pickFirst(row.rawUrl, row.url, row.mobileUrl)
    })
  })
  return {
    source: 'baidu-web',
    sourcePlatform: 'baidu',
    origin: 'board',
    items: finalizeItems(items)
  }
}
