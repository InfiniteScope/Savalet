---
doc_id: d_infblog_typescript
title: "TypeScript 简略教程"
slug: "typescript-tutorial"
url: "https://infinitescope.site/blog/typescript-tutorial"
workspace_id: ws_blog_public
visibility: blog-public
source_type: article
published_at: 2025-04-27T04:00:00Z
updated_at: 2025-04-27T04:00:00Z
tags: ["教程","TypeScript","前端"]
summary: "TypeScript 简介、环境搭建、基础语法、类型系统、泛型、模块到工程实践的简明教程。"
source: infblog-feed-snapshot-2026-11-18
---

>

本文主要内容转载自 CSDN 博主「前端极客探险家」，部分内容为本人原创（主要为原文补充了部分内容），遵循 [CC 4.0 BY-SA](http://creativecommons.org/licenses/by-sa/4.0/) 版权协议。原文链接：[https://blog.csdn.net/idree/article/details/147563077](https://blog.csdn.net/idree/article/details/147563077)

## 目录

- [一、TypeScript 简介](#%E4%B8%80typescript-%E7%AE%80%E4%BB%8B)

[1.1 什么是 TypeScript？](#11-%E4%BB%80%E4%B9%88%E6%98%AF-typescript)

- [1.2 为什么要使用 TypeScript？](#12-%E4%B8%BA%E4%BB%80%E4%B9%88%E8%A6%81%E4%BD%BF%E7%94%A8-typescript)

- [1.3为什么要学 TypeScript？](#13-%E4%B8%BA%E4%BB%80%E4%B9%88%E8%A6%81%E5%AD%A6-typescript)

- [二、环境搭建与基本使用](#%E4%BA%8C%E7%8E%AF%E5%A2%83%E6%90%AD%E5%BB%BA%E4%B8%8E%E5%9F%BA%E6%9C%AC%E4%BD%BF%E7%94%A8)

[2.1 安装 TypeScript](#21-%E5%AE%89%E8%A3%85-typescript)

- [2.2 编译运行 TypeScript](#22-%E7%BC%96%E8%AF%91%E8%BF%90%E8%A1%8C-typescript)

- [2.3 配置 tsconfig.json](#23-%E9%85%8D%E7%BD%AE-tsconfigjson)

- [三、基础语法](#%E4%B8%89%E5%9F%BA%E7%A1%80%E8%AF%AD%E6%B3%95)

[3.1 基础类型](#31-%E5%9F%BA%E7%A1%80%E7%B1%BB%E5%9E%8B)

- [3.2 枚举（Enum）](#32-%E6%9E%9A%E4%B8%BEenum)

- [3.3 接口（Interface）](#33-%E6%8E%A5%E5%8F%A3interface)

- [3.4 类（Class）](#34-%E7%B1%BBclass)

- [3.5 函数](#35-%E5%87%BD%E6%95%B0)

- [四、类型系统深入](#%E5%9B%9B%E7%B1%BB%E5%9E%8B%E7%B3%BB%E7%BB%9F%E6%B7%B1%E5%85%A5)

[4.1 类型断言（Type Assertion）](#41-%E7%B1%BB%E5%9E%8B%E6%96%AD%E8%A8%80type-assertion)

- [4.2 联合类型与交叉类型](#42-%E8%81%94%E5%90%88%E7%B1%BB%E5%9E%8B%E4%B8%8E%E4%BA%A4%E5%8F%89%E7%B1%BB%E5%9E%8B)

- [4.3 字面量类型（Literal Types）](#43-%E5%AD%97%E9%9D%A2%E9%87%8F%E7%B1%BB%E5%9E%8Bliteral-types)

- [五、泛型（Generics）](#%E4%BA%94%E6%B3%9B%E5%9E%8Bgenerics)

[5.1 基本泛型](#51-%E5%9F%BA%E6%9C%AC%E6%B3%9B%E5%9E%8B)

- [5.2 泛型接口与泛型类](#52-%E6%B3%9B%E5%9E%8B%E6%8E%A5%E5%8F%A3%E4%B8%8E%E6%B3%9B%E5%9E%8B%E7%B1%BB)

- [5.3 泛型约束（Constraints）](#53-%E6%B3%9B%E5%9E%8B%E7%BA%A6%E6%9D%9Fconstraints)

- [六、模块与命名空间](#%E5%85%AD%E6%A8%A1%E5%9D%97%E4%B8%8E%E5%91%BD%E5%90%8D%E7%A9%BA%E9%97%B4)

[6.1 模块导出与导入](#61-%E6%A8%A1%E5%9D%97%E5%AF%BC%E5%87%BA%E4%B8%8E%E5%AF%BC%E5%85%A5)

- [6.2 命名空间](#62-%E5%91%BD%E5%90%8D%E7%A9%BA%E9%97%B4)

- [七、高级特性](#%E4%B8%83%E9%AB%98%E7%BA%A7%E7%89%B9%E6%80%A7)

[7.1 装饰器（Decorators）](#71-%E8%A3%85%E9%A5%B0%E5%99%A8decorators)

- [7.2 声明合并（Declaration Merging）](#72-%E5%A3%B0%E6%98%8E%E5%90%88%E5%B9%B6declaration-merging)

- [7.3 条件类型（Conditional Types）](#73-%E6%9D%A1%E4%BB%B6%E7%B1%BB%E5%9E%8Bconditional-types)

- [八、常见错误与排查技巧](#%E5%85%AB%E5%B8%B8%E8%A7%81%E9%94%99%E8%AF%AF%E4%B8%8E%E6%8E%92%E6%9F%A5%E6%8A%80%E5%B7%A7)

- [九、工程应用实践](#%E4%B9%9D%E5%B7%A5%E7%A8%8B%E5%BA%94%E7%94%A8%E5%AE%9E%E8%B7%B5)

[9.1 使用 Vite 搭建 TypeScript 项目](#91-%E4%BD%BF%E7%94%A8-vite-%E6%90%AD%E5%BB%BA-typescript-%E9%A1%B9%E7%9B%AE)

- [9.2 React + TypeScript 项目搭建](#92-react-typescript-%E9%A1%B9%E7%9B%AE%E6%90%AD%E5%BB%BA)

- [9.3 Node.js + TypeScript 后端项目](#93-nodejs-typescript-%E5%90%8E%E7%AB%AF%E9%A1%B9%E7%9B%AE)

- [十、功能拓展与优化建议](#%E5%8D%81%E5%8A%9F%E8%83%BD%E6%8B%93%E5%B1%95%E4%B8%8E%E4%BC%98%E5%8C%96%E5%BB%BA%E8%AE%AE)

[10.1 集成 ESLint + Prettier](#101-%E9%9B%86%E6%88%90-eslint-prettier)

- [10.2 配置别名路径](#102-%E9%85%8D%E7%BD%AE%E5%88%AB%E5%90%8D%E8%B7%AF%E5%BE%84)

- [10.3 类型体操训练推荐](#103-%E7%B1%BB%E5%9E%8B%E4%BD%93%E6%93%8D%E8%AE%AD%E7%BB%83%E6%8E%A8%E8%8D%90)

- [十一、总结](#%E5%8D%81%E4%B8%80%E6%80%BB%E7%BB%93)

---

## 一、TypeScript 简介

### 1.1 什么是 TypeScript？

- TypeScript（简称 TS）是 JavaScript 的超集，支持 ECMAScript 标准。

- 增强了静态类型检查、接口编程和面向对象特性。

- 最终会被编译为浏览器可以执行的 JavaScript。

### 1.2 为什么要使用 TypeScript？

或许各位在书写JavaScript时遇到过许多难绷的语言设计缺陷，比如...

![图片描述](/uploads/mt6s74pi-280f583a.png)

由于JavaScript是于1995年，网景的一个老哥（Brendan Eich）仅用**10天**开发的脚本语言（最初发明这个语言的动机仅仅是网景希望能在网页上添加一些动态效果），导致该语言在发明之初就具有诸多不完善之处。

所以在2012年，微软开发并开源了**TypeScrpt**作为JavaScript的**超集**（类似C++与C之间的关系），提供了静态类型检查等现代语言常见的规范。所有TS代码在运行前都会被**编译**为JS代码，这也使得开发者所写的TS代码可以在所有支持JS的环境中。

### 1.3为什么要学 TypeScript？

由于web浏览器可使用HTML解释JavaScript，JS在**web开发领域**一直有着很高的市占率。而TS能够完美**兼容**曾经的JS项目且在易用性等方面表现突出，使TS很快获得了大量开发者的喜爱。

- 现在三大主流的前端框架React / Vue3 / Angular默认均使用TS进行开发；

- 后端框架 Node.js 也推崇普及TS；

- 依托npm的强大生态以及ts-node、tsx等工具，TS/JS也是当今前端/Node开发者发布npm包以及AI CLI工具的主要开发语言；

- 微软出品的Babylon.js为网页3D开发提供了便利，诸如Minecraft的官方网页怀旧版使用的就是框架搭配TS完成开发的。

简而言之，TypeScript具有以下优点：

- 提前发现错误：在编译阶段就发现大部分潜在问题。

- 提升开发体验：智能补全、接口提示、跳转定义。

- 更适合大型应用开发：类型约束，代码可维护性提升。

- 兼容现有 JavaScript 项目。

- 开发社区活跃，市占率高：GitHub2025开源项目贡献代码量，TypeScript超过Python/JavaScript等语言登顶榜首。

---

## 二、环境搭建与基本使用

### 2.1 安装 TypeScript

```bash
npm install -g typescript
```

### 2.2 编译运行 TypeScript

创建 `hello.ts`：

```typescript
const message: string = "Hello, TypeScript!";
console.log(message);
```

编译为 JavaScript：

```bash
tsc hello.ts
node hello.js
```

### 2.3 配置 tsconfig.json

生成配置文件：

```bash
tsc --init
```

常见配置说明：

```json
{
  "compilerOptions": {
    "target": "es6",
    "module": "commonjs",
    "strict": true,
    "outDir": "./dist",
    "rootDir": "./src",
    "esModuleInterop": true
  }
}
```

---

## 三、基础语法

### 3.1 基础类型

```typescript
let isDone: boolean = false;
let age: number = 25;
let username: string = "Alice";
let list: number[] = [1, 2, 3];
let tuple: [string, number] = ["hello", 10];
let notSure: any = 4;
let u: undefined = undefined;
let n: null = null;
```

### 3.2 枚举（Enum）

```typescript
enum Color { Red, Green, Blue }
let c: Color = Color.Green;
```

### 3.3 接口（Interface）

接口是描述一个类“应该长什么”样的数据类型，其支持多继承，且不能创建实例。对于TS，接口相关代码在编译后会完全消失，不会带入编译产物的JS代码中。

TS的接口性质上和Java、C#、Go、Rust等语言的接口有诸多相似，可类比。

```typescript
interface Person {
  name: string;
  age: number;
}

function greet(person: Person) {
  console.log(`Hello, ${person.name}`);
}
```

### 3.4 类（Class）

```typescript
class Animal {
  constructor(public name: string) {}

  move(distance: number = 0) {
    console.log(`${this.name} moved ${distance}m.`);
  }
}
```

接口与类（TypeScript中）的主要区别：

性质
接口-interface
类-class

本质
类的“蓝图”，只描述类的形态
实体，既有数据 又有行为

编译后的状态
完全消失
会形成JS代码产物

是否可以创建实例
不可实例化
可以 `new`

能有方法实现吗
只可声明方法，但不能有逻辑代码
可以有完整实现

能有构造函数吗
不可
可

是否可以多继承
可以，例如`extends A, B, C`
不可，只能单继承

运行时是否还存在
不存在
存在

### 3.5 函数

```typescript
function add(x: number, y: number): number {
  return x + y;
}

// 可选参数
function buildName(firstName: string, lastName?: string): string {
  return lastName ? `${firstName} ${lastName}` : firstName;
}

// 剩余参数
function pushItems(...items: number[]) {
  return items;
}
```

---

## 四、类型系统深入

### 4.1 类型断言（Type Assertion）

```typescript
let someValue: any = "this is a string";
let strLength: number = (someValue as string).length;
```

### 4.2 联合类型与交叉类型

```typescript
// 联合类型
function padLeft(value: string, padding: string | number) {
  // ...
}

// 交叉类型
type Admin = {
  name: string;
  privileges: string[];
};

type Employee = {
  name: string;
  startDate: Date;
};

type ElevatedEmployee = Admin & Employee;
```

### 4.3 字面量类型（Literal Types）

```typescript
type Direction = "Up" | "Down" | "Left" | "Right";
```

---

## 五、泛型（Generics）

为了解决静态类型语言在类型安全以及代码复用上的问题，现代语言普遍应用泛型。

TypeScript中的泛型和Java中的泛型最像，与C++中的模板、C#中的泛型均很类似。

泛型就像是一个万能模具，装类型的数据的时候就是什么数据类型；泛型的加入为不同项目、不同场景中的代码模块复用提供了便利，加强了程序的健壮性。

### 5.1 基本泛型

```typescript
function identity<T>(arg: T): T {
  return arg;
}
```

### 5.2 泛型接口与泛型类

```typescript
interface GenericIdentityFn<T> {
  (arg: T): T;
}

class GenericNumber<T> {
  zeroValue: T;
  add: (x: T, y: T) => T;
}
```

### 5.3 泛型约束（Constraints）

```typescript
interface Lengthwise {
  length: number;
}

function loggingIdentity<T extends Lengthwise>(arg: T): T {
  console.log(arg.length);
  return arg;
}
```

---

## 六、模块与命名空间

### 6.1 模块导出与导入

```typescript
// math.ts
export function add(x: number, y: number): number {
  return x + y;
}

// app.ts
import { add } from './math';
console.log(add(1, 2));
```

### 6.2 命名空间

```typescript
namespace Validation {
  export interface StringValidator {
    isAcceptable(s: string): boolean;
  }
}
```

---

## 七、高级特性

### 7.1 装饰器（Decorators）

装饰器类似Python中的函数装饰器、Java中的注解、C#中的特性、Rust中的属性宏，其类似将函数作为一个“基底”，通过“@其他函数名”的方式向这个函数上增加功能。

CSDN原文中给出的例子如下：

```typescript
function sealed(constructor: Function) {
  Object.seal(constructor);
  Object.seal(constructor.prototype);
}

@sealed
class Greeter {
  greeting: string;
  constructor(message: string) {
    this.greeting = message;
  }
}
```

但是这有一个更具体形象的例子：

```
// 定义一个装饰器：给方法加日志
function Log(target: any, propertyKey: string, descriptor: PropertyDescriptor) {
    const original = descriptor.value;
    descriptor.value = function (...args: any[]) {
        console.log(`调用了 ${propertyKey}，参数：`, args);
        const result = original.apply(this, args);
        console.log(`${propertyKey} 返回：`, result);
        return result;
    };
}

class Calculator {
    @Log
    add(a: number, b: number) {
        return a + b;
    }
}

const calc = new Calculator();
calc.add(1, 2);

// 输出：
// 调用了 add，参数： [1, 2]
// add 返回： 3
```

### 7.2 声明合并（Declaration Merging）

```typescript
interface Box {
  height: number;
  width: number;
}

interface Box {
  scale: number;
}

// 合并后 Box 同时具有 height、width、scale
```

### 7.3 条件类型（Conditional Types）

```typescript
type IsString<T> = T extends string ? true : false;
```

---

## 八、常见错误与排查技巧

错误信息
原因
解决方法

Property 'xxx' does not exist on type 'yyy'
类型不匹配
检查类型定义或使用类型断言

Cannot find name 'xxx'
未引入模块或变量
导入正确模块或声明

Argument of type 'xxx' is not assignable to parameter of type 'yyy'
参数类型不匹配
修改参数或函数定义

---

## 九、工程应用实践

### 9.1 使用 Vite 搭建 TypeScript 项目

```bash
npm create vite@latest my-ts-app -- --template vanilla-ts
cd my-ts-app
npm install
npm run dev
```

### 9.2 React + TypeScript 项目搭建

```bash
npx create-react-app my-react-app --template typescript
```

### 9.3 Node.js + TypeScript 后端项目

依赖安装：

```bash
npm install express
npm install -D typescript ts-node @types/node @types/express
```

基本服务器代码：

```typescript
import express from "express";
const app = express();

app.get("/", (req, res) => {
  res.send("Hello from TS Server");
});

app.listen(3000, () => {
  console.log("Server running on http://localhost:3000");
});
```

---

## 十、功能拓展与优化建议

### 10.1 集成 ESLint + Prettier

```bash
npm install -D eslint prettier eslint-config-prettier eslint-plugin-prettier
```

`.eslintrc.js`：

```javascript
module.exports = {
  parser: "@typescript-eslint/parser",
  extends: ["plugin:@typescript-eslint/recommended", "prettier"],
};
```

### 10.2 配置别名路径

`tsconfig.json`：

```json
{
  "compilerOptions": {
    "baseUrl": "./src",
    "paths": {
      "@components/*": ["components/*"]
    }
  }
}
```

使用时：

```typescript
import Button from "@components/Button";
```

### 10.3 类型体操训练推荐

- [type-challenges](https://github.com/type-challenges/type-challenges)

- 逐步掌握 infer、extends、条件类型、映射类型

---

## 十一、总结

TypeScript 是现代前端工程化的必备技术。掌握 TS，不仅可以提升项目质量，还可以在大型协作开发中立于不败之地。从入门到进阶，坚持动手实践，相信你可以成为 TypeScript 高手！

---

>

原文作者：[前端极客探险家](https://blog.csdn.net/idree)

> 原文链接：[https://blog.csdn.net/idree/article/details/147563077](https://blog.csdn.net/idree/article/details/147563077)

> 许可协议：[CC 4.0 BY-SA](http://creativecommons.org/licenses/by-sa/4.0/)
