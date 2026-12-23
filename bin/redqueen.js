// Windows 计划任务的入口。
// 和白皇后同机时，白皇后的 stop.ps1 / install-autostart.ps1 会按命令行「*src\index.js*」结束进程；
// 红皇后从这里启动，命令行里没有 src\index.js，不会被误杀。
import '../src/index.js';
