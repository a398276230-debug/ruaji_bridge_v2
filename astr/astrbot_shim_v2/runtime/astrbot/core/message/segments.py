"""OneBot v11 segment conversion. Preserve order and extensions on input."""
from __future__ import annotations

from collections.abc import Mapping
from dataclasses import fields, is_dataclass
from typing import Any

from . import components as c

_COMPONENTS = {cls.type.value.lower(): cls for cls in (
    c.Plain, c.At, c.AtAll, c.Face, c.Image, c.Record, c.Video, c.File, c.Reply,
    c.Forward, c.Node, c.Nodes, c.Poke, c.Json, c.Xml, c.WechatEmoji,
)}
_COMPONENTS.update(text=c.Plain, audio=c.Record, voice=c.Record)


def as_mapping(value: Any) -> dict:
    if isinstance(value, Mapping):
        return dict(value)
    if is_dataclass(value) and not isinstance(value, type):
        return {f.name: getattr(value, f.name) for f in fields(value)}
    if hasattr(value, 'model_dump'):
        return value.model_dump()
    return vars(value).copy() if hasattr(value, '__dict__') else {}


def _reply(data: dict) -> c.Reply:
    sender = as_mapping(data.get('sender'))
    data.setdefault('id', data.get('messageId') or data.get('message_id') or '')
    data.setdefault('sender_id', data.get('senderId') or data.get('userId') or data.get('user_id')
                    or sender.get('user_id') or sender.get('userId') or '')
    data.setdefault('sender_nickname', data.get('senderNickname') or data.get('nickname')
                    or data.get('userName') or sender.get('nickname') or '')
    data.setdefault('message_str', data.get('text') or data.get('content') or '')
    chain = data.get('chain') or data.get('segments') or data.get('message') or []
    data['chain'] = segments_to_components(chain)
    if not data['chain'] and data['message_str']:
        data['chain'] = [c.Plain(data['message_str'])]
    return c.Reply(**data)


def segment_to_component(segment: Any) -> c.BaseMessageComponent:
    if isinstance(segment, c.BaseMessageComponent):
        return segment
    if isinstance(segment, str):
        return c.Plain(segment)
    item = as_mapping(segment)
    kind = str(item.get('kind') or item.get('type') or 'unknown').lower()
    cls = _COMPONENTS.get(kind)
    data = {k: v for k, v in item.items() if k not in ('type', 'kind', 'raw', 'data')}
    if isinstance(item.get('data'), Mapping):
        data.update(item['data'])
    elif 'data' in item:
        data['text' if cls is c.Plain else 'data'] = item['data']
    if cls is None:
        part = c.Unknown(text=str(data.get('text', '')))
        part._segment = item
        return part
    if cls is c.Reply:
        return _reply(data)
    if cls is c.At:
        data.setdefault('qq', data.get('userId') or data.get('user_id') or data.get('target') or '')
        if str(data['qq']) == 'all':
            cls = c.AtAll
    if cls in (c.Image, c.File, c.Video, c.Record):
        local = data.get('localPath') or data.get('local_path')
        data['file'] = local or data.get('file') or data.get('url') or data.get('fileId') or ''
    if cls is c.Node and isinstance(data.get('content'), list):
        data['content'] = segments_to_components(data['content'])
    if cls in (c.Nodes, c.Forward) and data.get('nodes'):
        data['nodes'] = segments_to_components(data['nodes'])
    return cls(**data)


def segments_to_components(segments: Any) -> list[c.BaseMessageComponent]:
    if isinstance(segments, (str, Mapping, c.BaseMessageComponent)):
        segments = [segments]
    return [segment_to_component(item) for item in segments or ()]


def component_to_segment(part: c.BaseMessageComponent) -> dict:
    kind = part.type.value.lower()
    if isinstance(part, c.Unknown) and hasattr(part, '_segment'):
        return dict(part._segment)
    if isinstance(part, c.Plain):
        kind, data = 'text', {'text': part.text}
    elif isinstance(part, c.At):
        kind, data = 'at', {'qq': part.qq}
    elif isinstance(part, (c.Face, c.Reply)):
        data = {'id': part.id}
    elif isinstance(part, (c.Image, c.Record, c.Video, c.File)):
        data = {'file': part.file or part.url}
        for key in ('name', 'cache', 'proxy', 'timeout', 'magic', 'summary', 'subType'):
            value = getattr(part, key, None)
            if value not in (None, ''):
                data[key] = value
    elif isinstance(part, c.Forward) and part.id:
        data = {'id': part.id}
    elif isinstance(part, (c.Nodes, c.Forward)):
        data = {'nodes': chain_to_segments(part.nodes)}
    elif isinstance(part, c.Node):
        if getattr(part, 'id', None):
            data = {'id': part.id}
        else:
            data = {'uin': part.uin, 'name': part.name, 'content': chain_to_segments(part.content)}
            if part.time is not None:
                data['time'] = part.time
    elif isinstance(part, c.Poke):
        data = {k: v for k, v in (('qq', part.qq), ('type', part.poke_type), ('id', part.id)) if v != ''}
    else:
        data = part.toDict()['data']
    return {'type': kind, 'data': data}


def chain_to_segments(chain: Any) -> list[dict]:
    out = []
    for part in segments_to_components(chain):
        if isinstance(part, c.Nodes) or (isinstance(part, c.Forward) and not part.id):
            out.extend(chain_to_segments(part.nodes))
        else:
            out.append(component_to_segment(part))
    return out


def inbound_components(*, segments=(), media=(), reply_to=None, at_targets=(), text=''):
    parts = segments_to_components(segments)
    reply = next((p for p in parts if isinstance(p, c.Reply)), None)
    if reply_to:
        info = as_mapping(reply_to) or {'id': reply_to}
        enriched = _reply(info)
        if reply is None:
            reply = enriched
            parts.insert(0, reply)
        elif not enriched.id or not reply.id or reply.id == enriched.id:
            for key, value in vars(enriched).items():
                if value and not getattr(reply, key, None):
                    setattr(reply, key, value)
    mentions = {p.qq for p in parts if isinstance(p, c.At)}
    extra = []
    for target in at_targets or ():
        at = segment_to_component({'type': 'at', 'data': as_mapping(target) or {'qq': target}})
        if at.qq and at.qq not in mentions:
            extra.append(at)
            mentions.add(at.qq)
    index = int(bool(parts) and isinstance(parts[0], c.Reply))
    parts[index:index] = extra
    if text and not any(isinstance(p, c.Plain) for p in parts):
        parts.append(c.Plain(text))

    # Match each attachment once, including repeated images with the same URL.
    pending = list(parts) + (list(reply.chain) if reply else [])
    for entry in media or ():
        info = as_mapping(entry)
        attachment = segment_to_component(info)
        target = parts
        if info.get('origin') == 'quote':
            if reply is None:
                reply = c.Reply()
                parts.insert(0, reply)
            target = reply.chain
        candidates = [p for p in pending if p in target and type(p) is type(attachment)]
        match = next((p for p in candidates if any(
            getattr(p, key, None) and getattr(p, key) == getattr(attachment, key, None)
            for key in ('file', 'url', 'fileId', 'name'))), None)
        if match is None and candidates:
            # A local-only item can supplement a remote descriptor. Two
            # distinct remote URLs, however, describe separate attachments.
            url = info.get('url')
            match = next((p for p in candidates if not url or not str(getattr(p, 'url', '')).startswith(
                ('http://', 'https://'))), None)
        if match is None:
            target.append(attachment)
            continue
        pending.remove(match)
        for key, value in vars(attachment).items():
            if value is None or value == '':
                continue
            if key == 'url' and not info.get('url') and getattr(match, 'url', ''):
                continue
            setattr(match, key, value)
    return parts
