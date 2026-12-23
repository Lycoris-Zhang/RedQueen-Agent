红皇后的 Windows 部署脚本，用法见仓库 README 的「Windows 宿主机（与白皇后同机）」一节。

redqueen-hidden.vbs   计划任务调用的无窗口启动器（崩溃 10 秒后自动拉起）
install-autostart.ps1 自检 + 注册计划任务 RedQueenAgent（重复运行 = 重启；-Uninstall 取消）
start.ps1             前台运行（调试用）
stop.ps1              停止
common.ps1            共用函数
