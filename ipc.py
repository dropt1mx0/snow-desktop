"""Shared IPC and config helpers for Desktop Snow."""

import json
import os
import socket

RUNTIME_DIR = os.environ.get('XDG_RUNTIME_DIR') or '/tmp'
SOCKET_PATH = os.path.join(RUNTIME_DIR, 'snow-desktop.sock')
CONFIG_PATH = os.path.expanduser('~/.config/snow-desktop.json')


def send_cmd(payload):
    """Send a JSON command over the snow-desktop Unix socket and return parsed reply."""
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.settimeout(1.5)
    s.connect(SOCKET_PATH)
    s.sendall((json.dumps(payload) + '\n').encode('utf-8'))
    chunks = []
    while True:
        data = s.recv(4096)
        if not data:
            break
        chunks.append(data)
        if b'\n' in data:
            break
    s.close()
    raw = b''.join(chunks).decode('utf-8').strip()
    return json.loads(raw) if raw else {'ok': False}


def save_config(cfg):
    try:
        os.makedirs(os.path.dirname(CONFIG_PATH), exist_ok=True)
        with open(CONFIG_PATH, 'w', encoding='utf-8') as f:
            json.dump(cfg, f, indent=2)
    except OSError:
        pass


def load_config():
    try:
        with open(CONFIG_PATH, 'r', encoding='utf-8') as f:
            return json.load(f)
    except (OSError, json.JSONDecodeError):
        return None
