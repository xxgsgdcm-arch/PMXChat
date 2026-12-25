// Electron 预加载脚本（CommonJS）：只向页面暴露只读的桌面环境信息与 GPU 查询，不开放任何 Node 能力
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('pmxDesktop', {
  isElectron: true,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node,
  },
  /** 查询主进程拿到的真实 GPU 列表 / ANGLE 显卡名 / GPU 特性状态（只读） */
  gpuInfo: () => ipcRenderer.invoke('pmxchat:gpu-info'),
});