# 仓库维护

> MemFS 的 memory 目录是一个 git 仓库。这份文档说明它怎么被维护，以及怎么自己验证。
> 这是**参考文档**，不是每次操作都要读的规范；只在涉及仓库、提交或磁盘体积时才需要它。

---

`--autogc` 默认关闭；打开后，代码每 N 次 autoCommit 调一次 `git gc --auto`。但**提交数不是 git 的计量单位**：git 数的是松散对象。默认 `gc.auto=6700`，20 次提交大约只产生 60 个对象，要两千多次提交才够一次真正的打包——中间那些调用全是空转。

所以 `runGc()` 在调用时直接把阈值钉死，不依赖仓库本地配置：

```bash
git -c gc.autoDetach=false -c gc.auto=1000 gc --auto
```

`-c` 只对这一条命令生效，但因为它跟着代码走，换机器、重建 memory 仓库都不必再手设 `git config gc.auto`；仓库本地再设一遍也无害，只是冗余。

日志里的 `gc --auto completed` 只说明命令跑完了，不说明对象被打包了——`git gc --auto` 判定「不需要」时退出码同样是 0。代码现在只打 `checked` 加前后松散对象数（before -> after），不再断言 packed 或 no pack detected，但最硬的证据还是自己看：

```bash
git count-objects -v
```

`count` 是松散对象个数，`size` 是松散对象的体积（KB）。数字没降，就是没打包。2026-11-12 的实测：456 次提交、22 次调用、0 次落地；松散对象 1362 个 / 256 MB，已打包的 3797 个对象只有 7.5 MB——34 倍的差距。手动 gc 一次 5.74 秒，`.git` 从 265 MB 降到 6.16 MB。
