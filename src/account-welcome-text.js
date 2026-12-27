export function welcomeText({username,userName,password,uid},noticeOnly=false) {
 if (!noticeOnly && (typeof password !== 'string' || !password.trim())) throw Error('Missing temporary password');
 const personal='/remote_dir/home/'+username;
 return [
   userName+'你好，我是红皇后。',
   uid?'原集群用户名不符合命名规范，现已改为 '+username+'，原 SSH 私钥仍可使用，无需重新申请。':'祝融集群账号已开通。用户名为 '+username+'，请保管好申请时使用的 SSH 私钥。',
   noticeOnly?'临时密码和个人共享目录尚待确认，办好后我会再私发通知。':[
     'Linux 临时密码（仅本人使用，请勿转发）',
     password,
     '',
     '首次登录必须修改密码',
     '1. 请先打开交互式终端，用申请时的 SSH 私钥连接集群，用户名为 '+username+'。改密完成后再用 VS Code 或文件传输工具。',
     '2. 看到 Enter passphrase for key 时，输入你设置的本地私钥口令。若提示登录密码（password），输入上面的临时密码。两者用途不同。',
     '3. 看到 Current password 或 (current) UNIX password 时，输入上面的临时密码，即使刚刚输过也要再输一次。',
     '4. 看到 New password 时设置自己的新密码，看到 Retype new password 时再输入一次新密码。输入密码时屏幕不显示字符，输完按回车即可。',
     '5. 改密成功后如连接断开，重新登录即可。原 SSH 私钥仍可使用。若进入终端后未提示改密，请运行 passwd。遇到错误只发报错信息给管理员，不要发送密码或私钥。'
   ].join('\n'),
   '存储要求',
   '1. 请勿在 /persist_data 及其任何子目录存放个人文件。这是登录节点的本地存储，写满后可能导致家目录在该盘上的用户无法正常登录或启动程序。',
   '2. 代码、数据、模型、环境、缓存和作业输出请统一放在个人共享目录 '+personal+' 下。'+(noticeOnly?'目录未就绪时请联系管理员。':'请勿直接在 /remote_dir/home 下新建目录。登录后执行 cd '+personal+' 进入个人目录，再执行 mkdir -p projects 创建子目录。如个人目录不存在或无法写入，请联系管理员。')+'请勿将大文件留在 /home 或登录节点系统盘上。',
   'GPU 使用权限以研究单元当前状态为准。'
 ].join('\n\n');
}
