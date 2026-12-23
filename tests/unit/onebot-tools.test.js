import test from 'node:test';
import assert from 'node:assert/strict';
import {
  OneBotToolsExecutor,
  ONEBOT_TOOLS_MANIFEST,
  DEFAULT_FORWARD_MAX_DEPTH,
  DEFAULT_FORWARD_MAX_API_CALLS,
} from '../../src/tools/onebot-tools.js';
import { createFetchStub } from '../helpers.js';

const HTTP_URL = 'http://127.0.0.1:3000';

function buildExecutor(routes, opts = {}) {
  const fetchImpl = createFetchStub(routes);
  const executor = new OneBotToolsExecutor({
    httpUrl: HTTP_URL,
    accessToken: 'test-tok',
    fetchImpl,
    ...opts,
  });
  return { executor, fetchImpl };
}

test('OneBotToolsExecutor: 包含全部 21 个 OneBot 工具', () => {
  assert.equal(ONEBOT_TOOLS_MANIFEST.length, 21);
  const executor = new OneBotToolsExecutor();
  for (const item of ONEBOT_TOOLS_MANIFEST) {
    assert.equal(executor.isSupported(item.name), true);
    assert.ok(item.name);
    assert.ok(item.description);
    assert.ok(item.parameters);
  }
  const forwardTool = ONEBOT_TOOLS_MANIFEST.find((t) => t.name === 'get_forward_messages');
  assert.equal(forwardTool.parameters.properties.max_depth.default, DEFAULT_FORWARD_MAX_DEPTH);
});

test('OneBotToolsExecutor: 缺少必填参数时如实报错', async () => {
  const executor = new OneBotToolsExecutor({ httpUrl: 'http://127.0.0.1:39999' });

  // list_group_files 缺 group_id
  const res1 = await executor.execute('list_group_files', {});
  assert.equal(res1.ok, false);
  assert.equal(res1.error, 'missing_group_id');

  // send_poke 缺 user_id
  const res2 = await executor.execute('send_poke', {});
  assert.equal(res2.ok, false);
  assert.equal(res2.error, 'missing_user_id');

  // get_message_detail 缺 message_id
  const res3 = await executor.execute('get_message_detail', {});
  assert.equal(res3.ok, false);
  assert.equal(res3.error, 'missing_message_id');

  // get_forward_messages 缺 message_id / id
  const res4 = await executor.execute('get_forward_messages', {});
  assert.equal(res4.ok, false);
  assert.equal(res4.error, 'missing_message_id');
});

test('OneBotToolsExecutor: 支持网络断开/服务未就绪时友好返回', async () => {
  const executor = new OneBotToolsExecutor({ httpUrl: 'http://127.0.0.1:39999', forwardRequestTimeoutMs: 500 });
  const res = await executor.execute('list_joined_groups', {});
  assert.equal(res.ok, false);
  assert.equal(res.error, 'onebot_unreachable');
});

test('get_forward_messages: 单层正常合并转发保持既有返回契约且仅调用 1 次 API', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_forward_msg': ({ url }) => {
      assert.equal(url.searchParams.get('message_id'), '10086');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            messages: [
              {
                sender: { user_id: 10001, nickname: 'Alice' },
                time: 1735000000,
                message: [{ type: 'text', data: { text: '第一条消息' } }],
              },
              {
                sender: { user_id: 10002, nickname: 'Bob' },
                time: 1735000005,
                message: [{ type: 'text', data: { text: '第二条消息' } }],
              },
            ],
          },
        },
      };
    },
  });

  const res = await executor.execute('get_forward_messages', { message_id: '10086' });
  assert.equal(res.ok, true);
  assert.equal(res.messageId, '10086');
  assert.equal(res.truncated, false);
  assert.deepEqual(res.truncationReasons, []);
  assert.equal(res.messages.length, 2);
  assert.equal(res.messages[0].message[0].data.text, '第一条消息');
  assert.equal(res.messages[1].message[0].data.text, '第二条消息');
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(res.stats.apiCalls, 1);
  assert.equal(res.stats.reachedDepth, 1);
});

test('get_forward_messages: 负数 message_id 先走 get_msg 提取 resId 再以 { id: resId } 调 get_forward_msg（避开 SnowLuma <= 0 空载荷坑）', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_msg': ({ url }) => {
      assert.equal(url.searchParams.get('message_id'), '-2147483001');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            message_id: -2147483001,
            sender: { user_id: 10001, nickname: 'Alice' },
            message: [{ type: 'forward', data: { id: 'RES_SNOWLUMA_ROOT_01' } }],
          },
        },
      };
    },
    'GET /get_forward_msg': ({ url }) => {
      // 模拟 SnowLuma 行为：若收到负数 message_id 直接报错
      const mid = url.searchParams.get('message_id');
      if (mid && Number(mid) <= 0) {
        return {
          body: {
            status: 'failed',
            retcode: 200,
            message: 'download forward message payload is empty',
          },
        };
      }
      assert.equal(url.searchParams.get('id'), 'RES_SNOWLUMA_ROOT_01');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            messages: [
              {
                sender: { user_id: 10002, nickname: 'Bob' },
                message: [{ type: 'text', data: { text: '成功解包负数转发' } }],
              },
            ],
          },
        },
      };
    },
  });

  // 同时验证传入数值型负数 -2147483001 也能正常工作
  const res = await executor.execute('get_forward_messages', { message_id: -2147483001 });
  assert.equal(res.ok, true);
  assert.equal(res.messageId, '-2147483001');
  assert.equal(res.resolvedForwardId, 'RES_SNOWLUMA_ROOT_01');
  assert.equal(res.messages.length, 1);
  assert.equal(res.messages[0].message[0].data.text, '成功解包负数转发');
  assert.equal(fetchImpl.calls.length, 2);
  assert.ok(fetchImpl.calls[0].url.includes('/get_msg?message_id=-2147483001'));
  assert.ok(fetchImpl.calls[1].url.includes('/get_forward_msg?id=RES_SNOWLUMA_ROOT_01'));
});

test('get_forward_messages: 正数 message_id 首次失败时回退 get_msg（支持 CQ 码/forward_id），且兼容只认 message_id 参数的协议端', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_msg': ({ url }) => {
      assert.equal(url.searchParams.get('message_id'), '998877');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            message: '[CQ:forward,forward_id=RES_CQ_FALLBACK_99]',
            raw_message: '[CQ:forward,forward_id=RES_CQ_FALLBACK_99]',
          },
        },
      };
    },
    'GET /get_forward_msg': ({ url }) => {
      // 首次正数 message_id=998877 失败；第二次 ?id=RES_CQ_FALLBACK_99 模拟旧协议端只认 message_id；第三次 ?message_id=RES_CQ_FALLBACK_99 成功
      if (url.searchParams.get('message_id') === 'RES_CQ_FALLBACK_99') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [{ sender: { nickname: 'Carol' }, message: [{ type: 'text', data: { text: '回退链路通畅' } }] }],
            },
          },
        };
      }
      return {
        body: { status: 'failed', retcode: 1400, message: 'invalid forward id' },
      };
    },
  });

  const res = await executor.execute('get_forward_messages', { message_id: '998877' });
  assert.equal(res.ok, true);
  assert.equal(res.resolvedForwardId, 'RES_CQ_FALLBACK_99');
  assert.equal(res.messages[0].message[0].data.text, '回退链路通畅');
  assert.equal(fetchImpl.calls.length, 4);
  assert.ok(fetchImpl.calls[0].url.includes('/get_forward_msg?message_id=998877'));
  assert.ok(fetchImpl.calls[1].url.includes('/get_msg?message_id=998877'));
  assert.ok(fetchImpl.calls[2].url.includes('/get_forward_msg?id=RES_CQ_FALLBACK_99'));
  assert.ok(fetchImpl.calls[3].url.includes('/get_forward_msg?message_id=RES_CQ_FALLBACK_99'));
});

test('get_forward_messages: 3 层嵌套套娃递归展开（兼容 array message / node.data.content / CQ 字符串段）', async () => {
  const forwardTable = {
    RES_L1: [
      {
        sender: { user_id: 101, nickname: '外层群友' },
        time: 1735000100,
        message: [
          { type: 'text', data: { text: '外层导语' } },
          { type: 'forward', data: { id: 'RES_L2' } },
        ],
      },
    ],
    RES_L2: [
      {
        type: 'node',
        data: {
          user_id: '202',
          nickname: '二层群友A',
          content: [
            { type: 'text', data: { text: '二层正文' } },
            { type: 'forward', data: { res_id: 'RES_L3_A' } },
          ],
        },
      },
      {
        sender: { user_id: 203, nickname: '二层群友B' },
        message: '二层CQ转发[CQ:forward,id=RES_L3_B]',
      },
    ],
    RES_L3_A: [
      {
        sender: { user_id: 301, nickname: '三层群友A' },
        message: [{ type: 'text', data: { text: '最内层真相 A' } }],
      },
    ],
    RES_L3_B: [
      {
        sender: { user_id: 302, nickname: '三层群友B' },
        message: [{ type: 'text', data: { text: '最内层真相 B' } }],
      },
    ],
  };

  const { executor } = buildExecutor({
    'GET /get_msg': ({ url }) => {
      assert.equal(url.searchParams.get('message_id'), '-5001');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: { message: [{ type: 'forward', data: { id: 'RES_L1' } }] },
        },
      };
    },
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: { messages: forwardTable[id] },
        },
      };
    },
  });

  const res = await executor.execute('get_forward_messages', { message_id: '-5001' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, false);
  assert.equal(res.stats.reachedDepth, 3);
  assert.equal(res.stats.apiCalls, 5); // 1 次 get_msg + 4 次 get_forward_msg

  const l2Seg = res.messages[0].message[1];
  assert.equal(l2Seg.type, 'forward');
  assert.equal(l2Seg.data.id, 'RES_L2');
  assert.equal(l2Seg.data.expanded, true);
  assert.equal(l2Seg.data.source, 'api');
  assert.equal(l2Seg.data.messages.length, 2);

  // 二层 node.data.content 形态
  const l3SegA = l2Seg.data.messages[0].data.content[1];
  assert.equal(l3SegA.data.res_id, 'RES_L3_A');
  assert.equal(l3SegA.data.expanded, true);
  assert.equal(l3SegA.data.messages[0].message[0].data.text, '最内层真相 A');

  // 二层 CQ 字符串形态挂载到 node.forwards
  const l2CqNode = l2Seg.data.messages[1];
  assert.equal(l2CqNode.forwards.length, 1);
  assert.equal(l2CqNode.forwards[0].id, 'RES_L3_B');
  assert.equal(l2CqNode.forwards[0].expanded, true);
  assert.equal(l2CqNode.forwards[0].messages[0].message[0].data.text, '最内层真相 B');

  // 确保整棵树可干净 JSON 序列化
  assert.doesNotThrow(() => JSON.stringify(res));
});

test('get_forward_messages: 内联 content/messages/nodes 嵌套直接本地展开，不触发多余远程 API（空占位数组除外）', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      if (id === 'RES_OUTER_INLINE') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                {
                  sender: { nickname: 'NapCat内联节点' },
                  message: [
                    {
                      type: 'forward',
                      data: {
                        id: 'RES_INLINE_L2',
                        content: [
                          {
                            sender: { nickname: '内联二层' },
                            message: [
                              {
                                type: 'forward',
                                data: {
                                  id: 'RES_INLINE_L3',
                                  nodes: [
                                    {
                                      sender: { nickname: '内联三层' },
                                      message: [{ type: 'text', data: { text: '零额外API读到三层内联' } }],
                                    },
                                  ],
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },
                  ],
                },
                {
                  sender: { nickname: '空content占位但有id' },
                  message: [
                    {
                      type: 'forward',
                      data: { id: 'RES_EMPTY_PLACEHOLDER_NEEDS_API', content: [] },
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      if (id === 'RES_EMPTY_PLACEHOLDER_NEEDS_API') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [{ sender: { nickname: '远端补拉' }, message: [{ type: 'text', data: { text: '空数组占位成功走远端拉取' } }] }],
            },
          },
        };
      }
      throw new Error(`不应请求已经被内联的 ID: ${id}`);
    },
  });

  const res = await executor.execute('get_forward_messages', { id: 'RES_OUTER_INLINE' });
  assert.equal(res.ok, true);
  // 只有顶层 RES_OUTER_INLINE 和空数组占位的 RES_EMPTY_PLACEHOLDER_NEEDS_API 走了远程 API（共 2 次），RES_INLINE_L2 / RES_INLINE_L3 均 0 次远程调用
  assert.equal(fetchImpl.calls.length, 2);
  assert.equal(res.stats.apiCalls, 2);
  assert.equal(res.stats.inlineForwards, 2);

  const l2 = res.messages[0].message[0].data;
  assert.equal(l2.id, 'RES_INLINE_L2');
  assert.equal(l2.expanded, true);
  assert.equal(l2.source, 'inline');
  assert.equal(l2.content, undefined, '提升到 messages 后移除原 content，避免多层 JSON 指数级重复序列化');

  const l3 = l2.messages[0].message[0].data;
  assert.equal(l3.id, 'RES_INLINE_L3');
  assert.equal(l3.expanded, true);
  assert.equal(l3.source, 'inline');
  assert.equal(l3.messages[0].message[0].data.text, '零额外API读到三层内联');

  const placeholderFetched = res.messages[1].message[0].data;
  assert.equal(placeholderFetched.source, 'api');
  assert.equal(placeholderFetched.messages[0].message[0].data.text, '空数组占位成功走远端拉取');
});

test('get_forward_messages: 环检测（A -> B -> A 与自环）不死循环并留下清晰标记，且兄弟共享节点不被误杀', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_msg': ({ url }) => {
      assert.equal(url.searchParams.get('message_id'), '-777');
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: { message: [{ type: 'forward', data: { id: 'RES_A' } }] },
        },
      };
    },
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      if (id === 'RES_A') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                // 分支 1：A -> B -> A 循环，同时 B -> B 自环
                { message: [{ type: 'forward', data: { id: 'RES_B' } }] },
                // 分支 2 & 3：两个兄弟节点引用同一个非祖先共享包 RES_SHARED（DAG，非环！）
                { message: [{ type: 'forward', data: { id: 'RES_SHARED' } }] },
                { message: [{ type: 'forward', data: { id: 'RES_SHARED' } }] },
              ],
            },
          },
        };
      }
      if (id === 'RES_B') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                { message: [{ type: 'forward', data: { id: 'RES_A' } }] },
                { message: [{ type: 'forward', data: { id: 'RES_B' } }] },
              ],
            },
          },
        };
      }
      if (id === 'RES_SHARED') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [{ message: [{ type: 'text', data: { text: '共享正常内容' } }] }],
            },
          },
        };
      }
      throw new Error(`unexpected id: ${id}`);
    },
  });

  const res = await executor.execute('get_forward_messages', { message_id: '-777' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.ok(res.truncationReasons.includes('cycle_detected'));

  const nodeB = res.messages[0].message[0].data;
  assert.equal(nodeB.expanded, true);

  // B -> A 触发环截断
  const cycleToA = nodeB.messages[0].message[0].data;
  assert.equal(cycleToA.id, 'RES_A');
  assert.equal(cycleToA.expanded, false);
  assert.equal(cycleToA.truncated, true);
  assert.equal(cycleToA.truncationReason, 'cycle_detected');
  assert.match(cycleToA.placeholder, /循环引用/);

  // B -> B 自环触发环截断
  const selfLoopB = nodeB.messages[1].message[0].data;
  assert.equal(selfLoopB.id, 'RES_B');
  assert.equal(selfLoopB.expanded, false);
  assert.equal(selfLoopB.truncationReason, 'cycle_detected');

  // 两个兄弟 RES_SHARED 均正常展开，且命中单次调用内缓存只请求过 1 次 RES_SHARED
  const shared1 = res.messages[1].message[0].data;
  const shared2 = res.messages[2].message[0].data;
  assert.equal(shared1.expanded, true);
  assert.equal(shared2.expanded, true);
  assert.equal(shared1.messages[0].message[0].data.text, '共享正常内容');
  assert.equal(shared2.messages[0].message[0].data.text, '共享正常内容');
  assert.equal(fetchImpl.callsTo('id=RES_SHARED').length, 1);
  assert.doesNotThrow(() => JSON.stringify(res));
});

test('get_forward_messages: 深度上限截断（默认 6 层与自定义 max_depth）并留下清晰提示', async () => {
  // 构造 8 层链条：RES_D1 -> RES_D2 -> ... -> RES_D8
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      const level = Number(id.replace('RES_D', ''));
      const nextId = `RES_D${level + 1}`;
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            messages: [
              {
                message: [
                  { type: 'text', data: { text: `第 ${level} 层` } },
                  ...(level < 8 ? [{ type: 'forward', data: { id: nextId } }] : []),
                ],
              },
            ],
          },
        },
      };
    },
  });

  // 1. 默认 max_depth = 6：展开 D1..D6（共 6 次 API 调用），D6 内的 RES_D7 被深度上限截断
  const resDefault = await executor.execute('get_forward_messages', { id: 'RES_D1' });
  assert.equal(resDefault.ok, true);
  assert.equal(resDefault.truncated, true);
  assert.deepEqual(resDefault.truncationReasons, ['max_depth_exceeded']);
  assert.equal(resDefault.stats.maxDepth, DEFAULT_FORWARD_MAX_DEPTH);
  assert.equal(resDefault.stats.reachedDepth, 6);
  assert.equal(resDefault.stats.apiCalls, 6);
  assert.equal(fetchImpl.calls.length, 6);

  let cursor = resDefault.messages[0].message[1].data; // D2
  for (let depth = 2; depth <= 6; depth++) {
    assert.equal(cursor.expanded, true, `第 ${depth} 层应当已展开`);
    cursor = cursor.messages[0].message[1].data;
  }
  // 此时 cursor 是 D6 内的 RES_D7 段
  assert.equal(cursor.id, 'RES_D7');
  assert.equal(cursor.expanded, false);
  assert.equal(cursor.truncated, true);
  assert.equal(cursor.truncationReason, 'max_depth_exceeded');
  assert.match(cursor.placeholder, /RES_D7/);
  assert.match(cursor.placeholder, /6 层/);

  // 2. 显式传 max_depth: 2：只展开 D1、D2（新增 2 次 API 调用），RES_D3 被截断
  const resDepth2 = await executor.execute('get_forward_messages', { id: 'RES_D1', max_depth: 2 });
  assert.equal(resDepth2.ok, true);
  assert.equal(resDepth2.stats.reachedDepth, 2);
  assert.equal(resDepth2.stats.apiCalls, 2);
  const d3Seg = resDepth2.messages[0].message[1].data.messages[0].message[1].data;
  assert.equal(d3Seg.id, 'RES_D3');
  assert.equal(d3Seg.expanded, false);
  assert.equal(d3Seg.truncationReason, 'max_depth_exceeded');
});

test('get_forward_messages: API 调用总预算触顶（默认 30 次）时严格停止请求并标记截断原因', async () => {
  // 外层占 1 次 API 调用，内含 34 个不同子转发（总需求 35 次 > 默认上限 30 次）
  const childIds = Array.from({ length: 34 }, (_, i) => `RES_CHILD_${i + 1}`);
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      if (id === 'RES_BUDGET_ROOT') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: childIds.map((cid) => ({
                message: [{ type: 'forward', data: { id: cid } }],
              })),
            },
          },
        };
      }
      return {
        body: {
          status: 'ok',
          retcode: 0,
          data: {
            messages: [{ message: [{ type: 'text', data: { text: `内容:${id}` } }] }],
          },
        },
      };
    },
  });

  const res = await executor.execute('get_forward_messages', { id: 'RES_BUDGET_ROOT' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.deepEqual(res.truncationReasons, ['api_budget_exceeded']);
  // 严格等于默认上限 30 次（1 次外层 + 29 次子转发），绝不多发第 31 次请求
  assert.equal(fetchImpl.calls.length, DEFAULT_FORWARD_MAX_API_CALLS);
  assert.equal(res.stats.apiCalls, DEFAULT_FORWARD_MAX_API_CALLS);

  // 前 29 个子节点已展开，第 30~34 个子节点保留原 id 并标记 api_budget_exceeded
  assert.equal(res.messages[28].message[0].data.expanded, true);
  assert.equal(res.messages[28].message[0].data.messages[0].message[0].data.text, '内容:RES_CHILD_29');

  for (let idx = 29; idx < 34; idx++) {
    const segData = res.messages[idx].message[0].data;
    assert.equal(segData.id, `RES_CHILD_${idx + 1}`);
    assert.equal(segData.expanded, false);
    assert.equal(segData.truncated, true);
    assert.equal(segData.truncationReason, 'api_budget_exceeded');
    assert.match(segData.placeholder, /API 请求上限/);
  }
});

test('get_forward_messages: 某个内层节点拉取失败、空 payload 或缺 id 时保留原 id 与失败占位，不影响其余兄弟节点', async () => {
  const { executor, fetchImpl } = buildExecutor({
    'GET /get_forward_msg': ({ url }) => {
      const id = url.searchParams.get('id');
      if (id === 'RES_PARTIAL_ROOT') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [
                { sender: { nickname: '坏节点1' }, message: [{ type: 'forward', data: { id: 'RES_EXPIRED_EMPTY' } }] },
                { sender: { nickname: '坏节点2' }, message: [{ type: 'forward', data: { id: 'RES_NULL_DATA' } }] },
                { sender: { nickname: '空ID节点' }, message: [{ type: 'forward', data: { id: '' } }] },
                { sender: { nickname: '好兄弟节点' }, message: [{ type: 'forward', data: { id: 'RES_HEALTHY_SIBLING' } }] },
              ],
            },
          },
        };
      }
      if (id === 'RES_EXPIRED_EMPTY') {
        return {
          body: {
            status: 'failed',
            retcode: 200,
            message: 'download forward message payload is empty',
          },
        };
      }
      if (id === 'RES_NULL_DATA') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: null,
          },
        };
      }
      if (id === 'RES_HEALTHY_SIBLING') {
        return {
          body: {
            status: 'ok',
            retcode: 0,
            data: {
              messages: [{ sender: { nickname: '幸存者' }, message: [{ type: 'text', data: { text: '兄弟节点正常展开' } }] }],
            },
          },
        };
      }
      throw new Error(`不应发起额外请求: ${url}`);
    },
  });

  const res = await executor.execute('get_forward_messages', { id: 'RES_PARTIAL_ROOT' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, false);
  assert.equal(res.stats.failedForwards, 3);
  // SnowLuma 明确报 download forward message payload is empty 时不应再浪费一次 ?message_id=RES_EXPIRED_EMPTY 重试
  assert.equal(fetchImpl.callsTo('RES_EXPIRED_EMPTY').length, 1);

  const bad1 = res.messages[0].message[0].data;
  assert.equal(bad1.id, 'RES_EXPIRED_EMPTY');
  assert.equal(bad1.expanded, false);
  assert.match(bad1.errorMessage, /download forward message payload is empty/);
  assert.match(bad1.placeholder, /RES_EXPIRED_EMPTY/);

  const bad2 = res.messages[1].message[0].data;
  assert.equal(bad2.id, 'RES_NULL_DATA');
  assert.equal(bad2.expanded, false);
  assert.equal(bad2.error, 'empty_forward_payload');

  const bad3 = res.messages[2].message[0].data;
  assert.equal(bad3.expanded, false);
  assert.equal(bad3.error, 'missing_forward_id');

  const good = res.messages[3].message[0].data;
  assert.equal(good.id, 'RES_HEALTHY_SIBLING');
  assert.equal(good.expanded, true);
  assert.equal(good.messages[0].message[0].data.text, '兄弟节点正常展开');
});

test('get_forward_messages: 总体耗时触顶时平稳截断并标记 timeout_budget_exceeded', async () => {
  const { executor } = buildExecutor(
    {
      'GET /get_forward_msg': async ({ url }) => {
        const id = url.searchParams.get('id');
        if (id === 'RES_SLOW_ROOT') {
          await new Promise((r) => setTimeout(r, 70));
          return {
            body: {
              status: 'ok',
              retcode: 0,
              data: {
                messages: [{ message: [{ type: 'forward', data: { id: 'RES_SLOW_CHILD' } }] }],
              },
            },
          };
        }
        return {
          body: { status: 'ok', retcode: 0, data: { messages: [] } },
        };
      },
    },
    { forwardTotalTimeoutMs: 50, forwardRequestTimeoutMs: 200 },
  );

  const res = await executor.execute('get_forward_messages', { id: 'RES_SLOW_ROOT' });
  assert.equal(res.ok, true);
  assert.equal(res.truncated, true);
  assert.deepEqual(res.truncationReasons, ['timeout_budget_exceeded']);
  const child = res.messages[0].message[0].data;
  assert.equal(child.id, 'RES_SLOW_CHILD');
  assert.equal(child.expanded, false);
  assert.equal(child.truncationReason, 'timeout_budget_exceeded');
});
