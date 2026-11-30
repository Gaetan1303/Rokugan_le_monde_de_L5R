import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from "typeorm";

@Entity()
export class User {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'varchar', unique: true })
  email!: string;

  // Hash bcrypt uniquement. `select: false` : jamais chargé par défaut, donc jamais sérialisé par accident.
  // Pour le lire (connexion) : createQueryBuilder('user').addSelect('user.password').
  @Column({ type: 'varchar', length: 255, select: false })
  password!: string;

  @Column({ type: 'varchar', length: 50 })
  name!: string; // Nom de l'utilisateur

  @Column({ type: 'varchar', default: 'joueur' })
  role!: string; // "GM" ou "joueur"

  @CreateDateColumn()
  createdAt!: Date;
}
