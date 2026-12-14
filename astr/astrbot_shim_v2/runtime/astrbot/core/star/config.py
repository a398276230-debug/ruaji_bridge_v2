from copy import deepcopy
from astrbot.core import atomic_json


def merge(base, overrides):
    result = deepcopy(base)
    for key, value in overrides.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = merge(result[key], value)
        else:
            result[key] = deepcopy(value)
    return result


def defaults(schema):
    values = {}
    for key, field in schema.items():
        if field.get('type') == 'object':
            values[key] = merge(defaults(field.get('items', {})), field.get('default') or {})
        elif 'default' in field:
            values[key] = deepcopy(field['default'])
        elif field.get('type') in ('list', 'template_list'):
            values[key] = []
    return values


class AstrBotConfig(dict):
    def __init__(self, *args, schema=None, config_path=None, on_save=None, **kwargs):
        self.config_path = str(config_path or '')
        self.schema = schema or {}
        self.on_save = on_save
        super().__init__(merge(defaults(self.schema), dict(*args, **kwargs)))

    def save_config(self, replace_config=None):
        values = dict(self if replace_config is None else replace_config)
        if self.on_save:
            values = self.on_save(values) or values
        elif self.config_path:
            atomic_json(self.config_path, values)
        self.clear()
        self.update(values)

    save = save_config

    @classmethod
    def from_schema(cls, schema, config_path=None):
        return cls(schema=schema, config_path=config_path)
