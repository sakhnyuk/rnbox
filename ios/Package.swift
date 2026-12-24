// swift-tools-version: 6.0
import Foundation
import PackageDescription

// The React Native autolinker resolves this package through its libs alias.
let directory = URL(fileURLWithPath: #filePath).resolvingSymlinksInPath().deletingLastPathComponent()
let metadata = try Data(contentsOf: directory.deletingLastPathComponent().appendingPathComponent("package.json"))
struct Metadata: Decodable { let version: String }
let version = try JSONDecoder().decode(Metadata.self, from: metadata).version

let package = Package(
    name: "RNBoxEmbedded",
    platforms: [.iOS(.v15)],
    products: [.library(name: "RNBoxEmbedded", targets: ["RNBoxEmbedded"])],
    dependencies: [.package(name: "ReactNative", path: "../../../../xcframeworks")],
    targets: [
        .target(
            name: "RNBoxEmbedded",
            dependencies: [
                .product(name: "ReactHeaders", package: "ReactNative"),
                .product(name: "ReactNativeHeaders", package: "ReactNative"),
                .product(name: "ReactNativeDependenciesHeaders", package: "ReactNative"),
            ],
            path: ".",
            sources: ["RNBoxEmbedded.mm"],
            publicHeadersPath: ".",
            cxxSettings: [
                .define("DEBUG", .when(configuration: .debug)),
                .define("RNBOX_SWIFTPM_DEBUG", .when(configuration: .debug)),
                .define("RNBOX_VERSION", to: version, .when(configuration: .debug)),
            ]
        )
    ],
    cxxLanguageStandard: .cxx20
)
