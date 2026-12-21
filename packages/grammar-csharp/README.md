# @lscall/grammar-csharp

C# tree-sitter grammar (WebAssembly) for [lscall](https://www.npmjs.com/package/lscall).

## Install

```sh
npm install -g lscall @lscall/grammar-csharp
```

Without a global install:

```sh
npx -y -p lscall -p @lscall/grammar-csharp lscall scan .
```

## Usage

lscall resolves `@lscall/grammar-csharp/grammar.wasm` when it scans C# sources. If the pack is missing, lscall skips those files, counts them as unresolved and prints this install command. To install every optional pack at once, use [`lscall-full`](https://www.npmjs.com/package/lscall-full).

## Grammar

Built from `tree-sitter-wasms@0.1.13` (Unlicense), which packages the upstream tree-sitter C# grammar (MIT). The build is pinned by SHA-256 in lscall's `grammars.json`. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

## License

[MIT](LICENSE)
