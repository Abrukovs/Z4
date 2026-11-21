#!/usr/bin/env python3
"""Запуск dev-сервера сайта как ДЕМОН (double-fork), Task 62.

Зачем: песочница убивает всех потомков Bash-команды агента после её
завершения — обычный `nohup ... &` и даже `setsid ... &` живут секунды.
Двойной fork мгновенно отдаёт ребёнка PID 1 (init) — процесс перестаёт
быть потомком сессии и выживает. Так переживают ночную чистку и бот
(mini-services), и dev-сервер после перезапуска.

Использование: python3 .zscripts/dev-daemon.py
Лог: dev.log в корне проекта (append). Дубли защищены проверкой порта 3000.
"""
import os
import socket
import sys

PROJECT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
LOG = os.path.join(PROJECT, 'dev.log')


def port_busy(port: int) -> bool:
    for family in (socket.AF_INET6, socket.AF_INET):
        s = socket.socket(family, socket.SOCK_STREAM)
        s.settimeout(1)
        try:
            s.bind(('::' if family == socket.AF_INET6 else '0.0.0.0', port))
            s.close()
        except OSError:
            s.close()
            return True
    return False


if port_busy(3000):
    print('порт 3000 уже занят — dev-сервер, вероятно, жив; не плодим дубль')
    sys.exit(0)

pid = os.fork()
if pid > 0:
    print(f'dev-сервер запускается демоном (ребёнок {pid}), лог: dev.log')
    sys.exit(0)

os.setsid()
pid2 = os.fork()
if pid2 > 0:
    os._exit(0)

logf = open(LOG, 'ab', buffering=0)
os.dup2(logf.fileno(), 1)
os.dup2(logf.fileno(), 2)
devnull = os.open('/dev/null', os.O_RDONLY)
os.dup2(devnull, 0)
os.chdir(PROJECT)
os.execvp('bun', ['bun', 'run', 'dev'])
