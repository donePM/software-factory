// An ASP.NET API: a solution with a web project and an xUnit test project, a pinned SDK, and build output folders.
export const dotnetWeb: Record<string, string> = {
  'Shop.sln': 'Microsoft Visual Studio Solution File, Format Version 12.00\n',
  'global.json': '{\n  "sdk": {\n    "version": "8.0.404",\n    "rollForward": "latestFeature"\n  }\n}\n',
  'src/Shop.Api/Shop.Api.csproj': '<Project Sdk="Microsoft.NET.Sdk.Web">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n</Project>\n',
  'tests/Shop.Api.Tests/Shop.Api.Tests.csproj': '<Project Sdk="Microsoft.NET.Sdk">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n  </PropertyGroup>\n  <ItemGroup>\n    <PackageReference Include="xunit" Version="2.9.2" />\n  </ItemGroup>\n</Project>\n',
  'src/Shop.Api/obj/Shop.Api.csproj.nuget.g.props': '<Project />\n',
  'src/Shop.Api/bin/Debug/net8.0/Other.csproj': '<Project />\n',
}
