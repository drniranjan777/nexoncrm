-- DropForeignKey
ALTER TABLE "Employee" DROP CONSTRAINT "Employee_positionId_fkey";

-- DropForeignKey
ALTER TABLE "EmployeePosition" DROP CONSTRAINT "EmployeePosition_positionId_fkey";

-- DropForeignKey
ALTER TABLE "Payslip" DROP CONSTRAINT "Payslip_employeeId_fkey";

-- DropForeignKey
ALTER TABLE "Position" DROP CONSTRAINT "Position_departmentId_fkey";

-- AddForeignKey
ALTER TABLE "Position" ADD CONSTRAINT "Position_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "EmployeePosition" ADD CONSTRAINT "EmployeePosition_positionId_fkey" FOREIGN KEY ("positionId") REFERENCES "Position"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Payslip" ADD CONSTRAINT "Payslip_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- ───────────── Data: HR role and payroll permissions for existing workspaces ─────────────

INSERT INTO "Role" ("id", "tenantId", "key", "name", "description", "permissions", "isSystem")
SELECT 'role_hr_' || md5(t."id"), t."id", 'hr', 'HR', 'Employees, salaries and salary slips',
  ARRAY['dashboard.read', 'files.read', 'files.upload', 'employees.read', 'employees.manage', 'payroll.read', 'payroll.manage', 'payroll.summary'], true
FROM "Tenant" t
ON CONFLICT ("tenantId", "key") DO NOTHING;

UPDATE "Role" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['employees.read', 'employees.manage', 'payroll.read', 'payroll.manage', 'payroll.approve', 'payroll.summary']))
WHERE "isSystem" AND "key" IN ('owner', 'admin');
UPDATE "Role" SET "permissions" = ARRAY(SELECT DISTINCT unnest("permissions" || ARRAY['payroll.summary']))
WHERE "isSystem" AND "key" = 'accountant';
