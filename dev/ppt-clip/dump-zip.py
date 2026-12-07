# -*- coding: utf-8 -*-
# Print every part of an OPC zip (skips theme and binary media bodies).
import sys, io, zipfile
sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8')
with zipfile.ZipFile(sys.argv[1]) as z:
    for info in z.infolist():
        print('===', info.filename, info.file_size, 'method', info.compress_type)
        if 'theme' in info.filename or not info.filename.endswith(('.xml', '.rels')):
            continue
        print(z.read(info).decode('utf-8'))
