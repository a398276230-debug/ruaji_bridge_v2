"""One policy boundary for SDK sends, queued turns and OneBot actions."""
import asyncio
import os
from collections import deque
from uuid import uuid4

from astrbot.core.message import MessageChain
from astrbot.core.platform.astrbot_message import MessageSession
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_client_proxy import AiocqhttpClientProxy
from astrbot.core.star.context import current_package
from .event_mapper import startup


class HttpCallbacks:
    """Use an injected Layer 2 NetworkClient. No requests during construction."""
    def __init__(self, client, bridge, *, onebot_url=None, onebot_token_env=None):
        self.client, self.bridge = client, bridge
        self.onebot_url, self.onebot_token_env = onebot_url, onebot_token_env

    async def _post(self, url, token_env, payload):
        headers = {}
        if token_env:
            headers['Authorization'] = 'Bearer ' + os.environ[token_env]
        response = await self.client.request('POST', url, json=payload, headers=headers, max_retries=0)
        return response.json()

    async def outbound(self, payload):
        if not self.bridge.proactive_enabled:
            return False
        result = await self._post(self.bridge.outbound_url, self.bridge.token_env, payload)
        return result.get('ok', False)

    async def action(self, action, **params):
        if not self.onebot_url or not action.isidentifier():
            raise ValueError('Missing OneBot endpoint or invalid action')
        result = await self._post(self.onebot_url.rstrip('/') + '/' + action, self.onebot_token_env, params)
        if result.get('retcode', 0):
            raise RuntimeError('OneBot action failed')
        return result.get('data', result)


class OwnedQueue(asyncio.Queue):
    def __init__(self, dispatcher):
        super().__init__()
        self.dispatcher = dispatcher

    def put_nowait(self, event):
        owner = current_package.get()
        manager = self.dispatcher.manager
        return super().put_nowait((owner, manager.loaded.get(owner), startup.get(),
                                   self.dispatcher.context.shadow_mode, event))


class ActionProxy(AiocqhttpClientProxy):
    def __init__(self, dispatcher):
        super().__init__()
        self.dispatcher = dispatcher

    async def call_action(self, action, **params):
        d = self.dispatcher
        owner = current_package.get()
        actions = d.rules.profile(owner).get('allowed_onebot_actions', [])
        allowed = action in actions and (action in self.READ_ACTIONS or d.allowed(owner, startup.get()))
        d.audit.append(dict(pluginId=owner, action=action, blocked=not allowed))
        if not allowed:
            raise PermissionError('Action disabled')
        proxy = AiocqhttpClientProxy(d.action, allowed_bot_actions=actions, shadow_mode=d.context.shadow_mode)
        return await proxy.call_action(action, **params)


class ProactiveDispatcher:
    def __init__(self, manager, rules, *, outbound=None, action=None, enabled=True):
        self.manager, self.rules = manager, rules
        self.context = ctx = manager.context
        self.outbound, self.action, self.enabled = outbound, action, enabled
        self.audit = deque(maxlen=256)
        self.worker = None
        if not ctx.event_queue.empty():
            raise RuntimeError('Install dispatcher before enabling plugins')
        ctx.event_queue = ctx.platform.event_queue = OwnedQueue(self)
        ctx.platform.bot = ActionProxy(self)
        # Layer 1's send_message short-circuits shadow sends before the callback.
        # Bind the audited endpoint to both public SDK paths for this context.
        ctx.send_message = ctx.platform.send_callback = self.send_message

    def allowed(self, owner, is_startup):
        profile = self.rules.profile(owner)
        item = self.manager.loaded.get(owner)
        return bool(not self.context.shadow_mode and self.enabled and
                (not owner or (item and item.metadata and item.metadata.activated)) and
                profile.get('allow_proactive_send', False) and
                (not is_startup or profile.get('allow_startup_broadcast', False)))

    async def _deliver(self, owner, session, mode, chain, *, user='', initial=False, stale=False):
        _, kind, target = MessageSession.from_str(str(session)).to_session_id().split(':')
        allowed = not stale and self.allowed(owner, initial) and self.outbound is not None
        self.audit.append(dict(pluginId=owner, mode=mode, blocked=not allowed))
        if not allowed:
            return False
        payload = dict(mode=mode, targetType=kind, targetId=target, userId=user or (target if kind == 'private' else ''),
                       text=chain.get_plain_text(), segments=chain.to_segments(), pluginId=owner,
                       correlationId=uuid4().hex, origin='shim')
        return await self.outbound(payload) is not False

    async def send_message(self, session, message_chain):
        chain = message_chain if isinstance(message_chain, MessageChain) else MessageChain.from_segments(message_chain)
        return await self._deliver(current_package.get(), session, 'direct_send', chain, initial=startup.get())

    async def _consume(self):
        queue = self.context.event_queue
        while True:
            owner, generation, initial, shadow, event = await queue.get()
            try:
                chain = MessageChain(event.get_messages())
                if not chain.get_plain_text():
                    chain.message(event.get_message_str())
                await self._deliver(owner, event.unified_msg_origin, 'proactive_turn', chain,
                                    user=event.get_sender_id(), initial=initial,
                                    stale=shadow or generation is not self.manager.loaded.get(owner))
            except Exception as exc:
                self.audit.append(dict(pluginId=owner, error=type(exc).__name__))
            finally:
                queue.task_done()

    def start(self):
        if not self.worker or self.worker.done():
            self.worker = self.context.register_task(self._consume())

    async def close(self):
        if self.worker:
            self.worker.cancel()
            await asyncio.gather(self.worker, return_exceptions=True)
            self.worker = None
