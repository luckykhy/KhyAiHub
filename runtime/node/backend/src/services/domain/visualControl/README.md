# visualControl

三条视觉执行线（桌面、浏览器、手机）共用的验收、能力目录、阈值标定与任务日志。

- 谁用：ComputerUse、PhoneGuiAgent、WebBrowser 与只读 VisualControlTool。
- 为什么：把分散的截图比较、阈值和任务身份收敛到可测试的单一契约。
- 怎么验：`node --require ./tests/nodeTestEnvPin.cjs --test src/services/domain/visualControl/*.test.js`。

边界：本单元不直接批准桌面或手机动作；安全闸仍由各执行线负责。真机与公网验收不在这些单元测试内。
