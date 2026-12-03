'use strict';
/**
 * Мост между страницей и главным процессом. Три независимых API:
 *   window.owl         — окно питомца (состояние, клик, перенос);
 *   window.owlSettings — окно настроек (чтение, сохранение, запись клавиши);
 *   window.menuApi     — контекстное меню (пункты, выбор, закрытие).
 *
 * Приём мыши и попадание курсора страница не считает: это делает главный
 * процесс опросом (см. startHoverPoll), иначе первый клик после быстрого
 * наведения уходил в окно под совой.
 *
 * Renderer запущен с contextIsolation и sandbox, поэтому прямой доступ к Node
 * запрещён: всё, что нужно странице, описано здесь явно и по минимуму.
 */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('owl', {
  onState: (cb) => ipcRenderer.on('owl:state', (_e, payload) => cb(payload)),
  onDeliver: (cb) => ipcRenderer.on('owl:deliver', (_e, payload) => cb(payload)),
  click: (mode) => ipcRenderer.send('owl:clicked', mode),
  context: () => ipcRenderer.send('owl:context'),
  row: (id) => ipcRenderer.send('owl:row', id),
  collapse: () => ipcRenderer.send('owl:collapse'),
  hover: (over) => ipcRenderer.send('owl:hover', !!over),
  dragStart: (point) => ipcRenderer.send('owl:drag-start', point),
  dragCancel: () => ipcRenderer.send('owl:drag-cancel'),
  dragEnd: () => ipcRenderer.send('owl:drag-end'),
  rendered: (id) => ipcRenderer.send('owl:rendered', id),
  error: (message) => ipcRenderer.send('owl:error', String(message)),
});

contextBridge.exposeInMainWorld('owlSettings', {
  get: () => ipcRenderer.invoke('settings:get'),
  save: (next) => ipcRenderer.invoke('settings:save', next),
  strings: (language) => ipcRenderer.invoke('settings:strings', language),
  close: () => ipcRenderer.send('settings:close'),
  onState: (cb) => ipcRenderer.on('settings:state', (_e, payload) => cb(payload)),
  recordStart: () => ipcRenderer.send('settings:record-start'),
  recordStop: () => ipcRenderer.send('settings:record-stop'),
  onCaptured: (cb) => ipcRenderer.on('settings:captured', (_e, accelerator) => cb(accelerator)),
  onCancelRecord: (cb) => ipcRenderer.on('settings:cancel-record', () => cb()),
});

contextBridge.exposeInMainWorld('menuApi', {
  onItems: (cb) => ipcRenderer.on('menu:items', (_e, items) => cb(items)),
  select: (id) => ipcRenderer.send('menu:select', id),
  close: () => ipcRenderer.send('menu:close'),
});
