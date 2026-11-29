using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace FileSync.Api.Data.Migrations
{
    /// <inheritdoc />
    public partial class DeviceDeleteRequests : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<DateTime>(
                name: "DeleteOnDeviceRequestedAt",
                table: "DeviceFiles",
                type: "TEXT",
                nullable: true);
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(
                name: "DeleteOnDeviceRequestedAt",
                table: "DeviceFiles");
        }
    }
}
