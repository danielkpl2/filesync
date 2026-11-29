using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FileSync.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class CloudETag : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "CloudETag",
                table: "DeviceFiles",
                type: "TEXT",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "CloudETag",
                table: "DeviceFiles");
        }
    }
}
