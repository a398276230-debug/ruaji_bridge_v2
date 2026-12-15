"""Bounded, read-only traversal of an opted-in plugin's graph store."""
from types import SimpleNamespace


def graph_tool(name, store):
    async def query(ctx, entity, depth=2):
        if not isinstance(entity, str) or not entity.strip() or type(depth) is not int:
            raise TypeError('Expected an entity and an integer depth')
        if store is None:
            return dict(ok=False, error='graph_store_unavailable', found=False)
        term = entity.strip()
        seeds = await store.search_nodes_by_tokens(list(dict.fromkeys([term, term.lower()])), limit=8)
        frontier = [int(n['id']) for n in seeds]
        visited = set(frontier)
        entries = {}
        walked = 0
        while frontier and walked < max(1, min(depth, 3)):
            for entry in await store.get_entries_for_node_ids(frontier, limit=40):
                entries.setdefault(entry['entry_id'], entry)
            walked += 1
            neighbors = await store.get_neighbor_node_ids(frontier, limit=60)
            frontier = [node for node in neighbors if node not in visited]
            visited.update(frontier)
        ids = sorted({e['source_memory_id'] for e in entries.values() if e.get('source_memory_id')})[:24]
        graph = await store.get_subgraph_for_memories(ids) if ids else {}
        labels = {n['id']: n.get('label') or n.get('canonical_value') for n in graph.get('nodes', [])}
        relations = [dict(source=labels[e['source']], target=labels[e['target']], relation=e.get('relation_type'),
                          weight=e.get('weight') or 0, confidence=e.get('confidence') or 0)
                     for e in graph.get('edges', []) if e.get('status', 'active') == 'active'
                     and labels.get(e['source']) and labels.get(e['target'])]
        statements = [dict(content=e.get('content'), type=e.get('entry_type'), relation=e.get('relation_type'),
                           score=e.get('score') or 0, memoryId=e.get('source_memory_id')) for e in entries.values()]
        return dict(ok=True, entity=term, found=bool(seeds), hopsWalked=walked, nodesVisited=len(visited),
                    seeds=[dict(id=n['id'], value=n.get('node_value'), type=n.get('node_type')) for n in seeds],
                    relations=sorted(relations, key=lambda r: -r['weight']),
                    statements=sorted(statements, key=lambda s: -s['score']))

    return SimpleNamespace(name=name, description='按实体查询记忆图谱中的关系与陈述。', call=query,
                        parameters=dict(type='object', required=['entity'], properties=dict(entity=dict(type='string'),
                            depth=dict(type='integer', minimum=1, maximum=3, default=2))))
