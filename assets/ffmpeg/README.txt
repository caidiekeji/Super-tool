ffmpeg（Windows x64 静态构建，v4.1.1，含 libx264 / libvpx / libopus / AAC）
来源：npm 包 @ffmpeg-installer/win32-x64@4.1.0
许可：GPL（--enable-gpl）。DeskFlow 以独立进程调用该二进制完成视频转码，
      二进制本身与本项目源码相互独立，分发时请保留本说明与 GPL 声明。

打包：electron-builder 通过 package.json 的 extraResources 把本目录复制到
      <安装目录>/resources/ffmpeg/，运行时由主进程 resolveFfmpeg() 定位。
开发：Linux/macOS 下直接使用系统 PATH 里的 ffmpeg；也可用环境变量
      DESKFLOW_FFMPEG 指定任意路径。
